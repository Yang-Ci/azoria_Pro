//! Read already connected BlueZ devices only. No discovery, pairing or writes.
use super::{device_kind, Device, DeviceKind};
use std::{
    collections::{HashMap, HashSet},
    process::Command,
    time::{Duration, Instant},
};

fn bluez(args: &[&str]) -> Option<String> {
    let output = Command::new("timeout")
        .args(["3", "bluetoothctl"])
        .args(args)
        .env("LC_ALL", "C")
        .output()
        .ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

fn details(id: &str, info: &str) -> Option<Device> {
    let prop = |name: &str| {
        info.lines()
            .find_map(|line| line.trim().strip_prefix(name).map(str::trim))
    };
    if prop("Connected:") != Some("yes") {
        return None;
    }
    let name = prop("Alias:")
        .or_else(|| prop("Name:"))
        .unwrap_or("蓝牙耳机")
        .to_owned();
    let class = prop("Class:").and_then(|v| {
        u32::from_str_radix(v.split_whitespace().next()?.trim_start_matches("0x"), 16).ok()
    });
    let kind = match prop("Icon:") {
        Some("audio-headset" | "audio-headphones") => DeviceKind::Headphones,
        Some("audio-card" | "audio-speakers") => DeviceKind::Speaker,
        Some(icon) if icon.starts_with("input-") => DeviceKind::Other,
        _ => device_kind(&name, true, class),
    };
    let battery = prop("Battery Percentage:")
        .and_then(|v| {
            let word = v.split_whitespace().next()?;
            if let Some(hex) = word.strip_prefix("0x") {
                u8::from_str_radix(hex, 16).ok()
            } else {
                word.trim_end_matches('%').parse().ok()
            }
        })
        .filter(|v| *v <= 100);
    Some(Device {
        id: id.into(),
        name,
        battery,
        kind,
    })
}

#[derive(Default)]
pub(super) struct Devices(HashMap<String, (Device, Instant)>);
impl Devices {
    pub fn query(&mut self) -> Result<Vec<Device>, ()> {
        let connected = bluez(&["devices", "Connected"]).ok_or(())?;
        let ids: HashSet<_> = connected
            .lines()
            .filter_map(|l| l.strip_prefix("Device ")?.split_whitespace().next())
            .filter(|id| {
                id.len() == 17
                    && id.split(':').count() == 6
                    && id
                        .split(':')
                        .all(|x| x.len() == 2 && u8::from_str_radix(x, 16).is_ok())
            })
            .collect();
        self.0.retain(|id, _| ids.contains(id.as_str()));
        let mut result = Vec::new();
        for id in ids {
            // Battery1 sometimes appears shortly after the audio profile connects.
            if self
                .0
                .get(id)
                .is_none_or(|(_, until)| Instant::now() >= *until)
            {
                if let Some(device) = bluez(&["info", id]).and_then(|s| details(id, &s)) {
                    let delay = if device.is_audio()
                        && device.battery.is_none()
                        && !self.0.contains_key(id)
                    {
                        1
                    } else {
                        45
                    };
                    self.0.insert(
                        id.to_owned(),
                        (device, Instant::now() + Duration::from_secs(delay)),
                    );
                }
            }
            if let Some((d, _)) = self.0.get(id).filter(|(d, _)| d.is_audio()) {
                result.push(d.clone());
            }
        }
        result.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn headset_battery_is_optional_and_hid_is_excluded() {
        let info = "Alias: 测试耳机\n Icon: audio-headset\n Connected: yes\n";
        let dev = details("one", &format!("{info} Battery Percentage: 0x50 (80)")).unwrap();
        assert!(dev.is_audio());
        assert_eq!(dev.battery, Some(80));
        assert_eq!(details("one", info).unwrap().battery, None);
        assert!(
            !details("two", &info.replace("audio-headset", "input-mouse"))
                .unwrap()
                .is_audio()
        );
        assert!(details("three", &info.replace("yes", "no")).is_none());
    }
}
