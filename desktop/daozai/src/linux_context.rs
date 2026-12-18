//! Primary clock only. Reduce desktop activity to a boolean locally. Never
//! forward titles, microphone data, screen contents or PipeWire metadata.
use serde_json::Value;
use std::{
    process::Command,
    sync::mpsc::{self, Receiver},
    time::{Duration, Instant},
};
use x11rb::{
    connection::Connection,
    protocol::xproto::{AtomEnum, ConnectionExt},
    rust_connection::RustConnection,
};

x11rb::atom_manager! {
    Atoms: Cookies {
        _NET_ACTIVE_WINDOW,
        _NET_WM_NAME,
    }
}

fn contains_any(s: &str, terms: &[&str]) -> bool {
    terms.iter().any(|term| s.contains(term))
}

fn meeting_or_presentation(title: &str) -> bool {
    let title = title.to_lowercase();
    contains_any(
        &title,
        &[
            "zoom meeting",
            "zoom 会议",
            "腾讯会议中",
            "会议中 - 腾讯会议",
            "飞书会议",
            "钉钉会议",
            "正在共享屏幕",
            "正在共享你的屏幕",
            "分享屏幕中",
            "sharing your screen",
            "meet - ",
            "google meet - ",
            "webex meeting",
            "teams meeting",
            "meeting | microsoft teams",
            "会议 | microsoft teams",
            "腾讯会议 - ",
            "powerpoint slide show",
            "powerpoint 幻灯片放映",
            "幻灯片放映 -",
            "正在演示",
            "libreoffice impress — presentation",
            "演讲者视图",
            "presenter view",
        ],
    )
}

fn foreground(conn: &RustConnection, atoms: &Atoms, root: u32) -> Option<bool> {
    let active = conn
        .get_property(
            false,
            root,
            atoms._NET_ACTIVE_WINDOW,
            AtomEnum::WINDOW,
            0,
            1,
        )
        .ok()?
        .reply()
        .ok()?;
    let id = active.value32()?.next()?;
    if id == 0 {
        return Some(false);
    }
    let name = conn
        .get_property(false, id, atoms._NET_WM_NAME, AtomEnum::ANY, 0, 256)
        .ok()?
        .reply()
        .ok()?;
    Some(meeting_or_presentation(&String::from_utf8_lossy(
        &name.value,
    )))
}

fn active_streams(nodes: &Value) -> bool {
    nodes.as_array().into_iter().flatten().any(|node| {
        let info = &node["info"];
        if info["state"] != "running" {
            return false;
        }
        let p = &info["props"];
        let field = |key: &str| p[key].as_str().unwrap_or("");
        let class = field("media.class");
        let role = field("media.role");
        let app = format!(
            "{} {} {} {}",
            field("application.process.binary"),
            field("application.name"),
            field("node.name"),
            field("media.name")
        )
        .to_lowercase();
        let recorder = field("application.process.binary") == "obs"
            || contains_any(
                &app,
                &[
                    "obs-studio",
                    "obs studio",
                    "obs-source",
                    "obs-pipewire",
                    "kooha",
                    "simplescreenrecorder",
                    "vokoscreen",
                    "kazam",
                    "screencast",
                    "screen-cast",
                    "screen capture",
                ],
            );
        if class.contains("Video")
            && (role == "Screen"
                || recorder
                || field("media.category") == "Capture"
                    && field("media.type") == "Video"
                    && role != "Camera"
                    && app.contains("mutter"))
        {
            return true;
        }
        if !class.starts_with("Stream/Input/") {
            return false;
        }
        recorder
            || matches!(role, "Communication" | "Conference" | "Phone" | "Screen")
            || contains_any(
                &app,
                &[
                    "zoom",
                    "wemeet",
                    "tencent meeting",
                    "webex",
                    "teams",
                    "feishu",
                    "lark",
                    "dingtalk",
                    "google meet",
                    "webrtc",
                    "discord",
                    "ffmpeg",
                ],
            )
    })
}

fn sharing() -> Option<bool> {
    let output = Command::new("timeout")
        .args(["2", "pw-dump", "-N", "Node"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    Some(active_streams(
        &serde_json::from_slice(&output.stdout).ok()?,
    ))
}

pub fn watch() -> Receiver<bool> {
    let (tx, rx) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let x11 = x11rb::connect(None).ok().and_then(|(conn, screen)| {
            let root = conn.setup().roots[screen].root;
            let atoms = Atoms::new(&conn).ok()?.reply().ok()?;
            Some((conn, atoms, root))
        });
        let mut last_active = None;
        loop {
            let active = x11
                .as_ref()
                .and_then(|(conn, atoms, root)| foreground(conn, atoms, *root))
                .unwrap_or(false)
                || sharing().unwrap_or(false);
            if active {
                last_active = Some(Instant::now());
            }
            // Bridge short capture interruptions and window switches.
            if tx
                .send(last_active.is_some_and(|at| at.elapsed() < Duration::from_secs(3)))
                .is_err()
            {
                break;
            }
            std::thread::sleep(Duration::from_millis(1200));
        }
    });
    rx
}

pub fn power() -> (Option<u8>, bool) {
    let Ok(entries) = std::fs::read_dir("/sys/class/power_supply") else {
        return (None, false);
    };
    let (mut mains, mut usb, mut battery) = (None, false, None);
    for entry in entries.flatten() {
        let path = entry.path();
        let read = |key: &str| {
            std::fs::read_to_string(path.join(key))
                .unwrap_or_default()
                .trim()
                .to_owned()
        };
        match read("type").as_str() {
            "Mains" => {
                if let Ok(v) = read("online").parse::<u8>() {
                    mains = Some(mains.unwrap_or(false) || v == 1)
                }
            }
            "USB" | "USB_C" | "USB_PD" => usb |= read("online") == "1",
            "Battery" if read("scope") != "Device" && battery.is_none() => {
                if let Ok(level) = read("capacity").parse::<u8>() {
                    battery = Some((level.min(100), read("status")));
                }
            }
            _ => {}
        }
    }
    let Some((level, status)) = battery else {
        return (None, false);
    };
    (Some(level), plugged_in(mains, usb, &status))
}
fn plugged_in(mains: Option<bool>, usb: bool, status: &str) -> bool {
    mains.unwrap_or(usb || matches!(status, "Charging" | "Full"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn active_capture_is_distinct_from_music_or_an_idle_camera() {
        let node = |class: &str, role: &str, state: &str, app: &str| json!([{"info":{"state":state,"props":{"media.class":class,"media.role":role,"application.name":app}}}]);
        assert!(active_streams(&node(
            "Video/Source",
            "Screen",
            "running",
            "Mutter"
        )));
        assert!(active_streams(&node(
            "Stream/Input/Audio",
            "Communication",
            "running",
            "Browser"
        )));
        assert!(active_streams(&node(
            "Stream/Input/Video",
            "",
            "running",
            "OBS Studio"
        )));
        assert!(!active_streams(&node(
            "Video/Source",
            "Screen",
            "suspended",
            "Mutter"
        )));
        assert!(!active_streams(&node(
            "Stream/Output/Audio",
            "Music",
            "running",
            "Browser"
        )));
        assert!(meeting_or_presentation("Zoom Meeting"));
        assert!(meeting_or_presentation("PowerPoint 幻灯片放映 - 周会"));
        assert!(!meeting_or_presentation("周会.pptx - PowerPoint"));
    }
    #[test]
    fn plugged_at_charge_limit_is_still_on_ac() {
        assert!(plugged_in(Some(true), false, "Not charging"));
        assert!(!plugged_in(Some(false), false, "Full"));
        assert!(plugged_in(None, true, "Not charging"));
    }
}
