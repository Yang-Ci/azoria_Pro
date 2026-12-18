//! Sample the desktop's default output away from the UI thread.
use std::{process::Command, sync::mpsc::{self, Receiver, Sender}, time::Duration};

use std::{io::{BufRead, BufReader}, os::unix::process::CommandExt, process::Stdio};

pub enum Action { Volume(u32), ToggleMute }

fn output(args: &[&str]) -> Option<String> {
    let out = Command::new("pactl").env("LC_ALL","C").args(args).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}
fn parse(volume: &str, mute: &str) -> Option<(u32, bool)> {
    let percent = volume.split_whitespace().find_map(|part| part.strip_suffix('%')?.parse::<u32>().ok())?;
    let muted = match mute.trim().strip_prefix("Mute:")?.trim() { "yes" => true, "no" => false, _ => return None };
    Some((percent.min(100), muted))
}
fn subscribe(wake: mpsc::SyncSender<()>) {
    let mut command = Command::new("pactl");
    command.arg("subscribe").env("LC_ALL","C").stdout(Stdio::piped()).stderr(Stdio::null());
    // The island can be terminated by its parent without running destructors.
    // Bind the subscriber to this thread's lifetime, including that case.
    let parent = std::process::id();
    unsafe {
        command.pre_exec(move || {
            if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            if libc::getppid() as u32 != parent { libc::_exit(1); }
            Ok(())
        });
    }
    let Ok(mut child) = command.spawn() else { return };
    if let Some(stdout) = child.stdout.take() {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if (line.contains(" on sink #") || line.contains(" on server #"))
                && matches!(wake.try_send(()), Err(mpsc::TrySendError::Disconnected(_))) { break; }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}
pub fn start(ctx: eframe::egui::Context, listen: bool) -> (Receiver<Option<(u32, bool)>>, Sender<Action>) {
    let (tx, rx) = mpsc::sync_channel(1);
    let (command_tx, command_rx) = mpsc::channel();
    std::thread::spawn(move || {
        while let Ok(action) = command_rx.recv() {
            match action {
                Action::Volume(value) => {
                    let _ = Command::new("pactl").args(["set-sink-volume", "@DEFAULT_SINK@", &format!("{}%", value.min(100))]).status();
                    let _ = Command::new("pactl").args(["set-sink-mute", "@DEFAULT_SINK@", "0"]).status();
                }
                Action::ToggleMute => { let _ = Command::new("pactl").args(["set-sink-mute", "@DEFAULT_SINK@", "toggle"]).status(); }
            }
        }
    });
    let (wake, changes) = mpsc::sync_channel(1);
    if listen {
        let sender = wake.clone();
        std::thread::spawn(move || subscribe(sender));
    }
    std::thread::spawn(move || loop {
        let value = output(&["get-sink-volume", "@DEFAULT_SINK@"]).zip(output(&["get-sink-mute", "@DEFAULT_SINK@"]))
            .and_then(|(volume, mute)| parse(&volume, &mute));
        match tx.send(value) {
            Ok(()) => ctx.request_repaint(),
            Err(_) => break,
        }
        // Keep a sender alive for the polling fallback when Pulse is absent.
        let _keep_alive = &wake;
        if changes.recv_timeout(Duration::from_secs(2)).is_ok() {
            std::thread::sleep(Duration::from_millis(32));
            let _ = changes.try_recv();
        }
    });
    (rx, command_tx)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_default_sink_and_handles_missing_data() {
        assert_eq!(parse("Volume: front-left: 32768 / 50% / -18.06 dB", "Mute: no"), Some((50, false)));
        assert_eq!(parse("Volume: front-left: 65536 / 100%", "Mute: yes"), Some((100, true)));
        assert_eq!(parse("no output", "Mute: no"), None);
    }
}
