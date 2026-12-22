//! Runs the bundled daemon so nobody has to start it by hand: starts it, starts it again if it
//! stops, and ends it on quit. In dev builds there is no bundled daemon and this does nothing
//! (run `pnpm lsd serve`).

use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const TICK: Duration = Duration::from_millis(500);

#[derive(Default, Clone)]
pub struct Daemon {
    child: Arc<Mutex<Option<Child>>>,
    quitting: Arc<AtomicBool>,
    /// Set by restart(): start again now instead of waiting out the delay.
    hurry: Arc<AtomicBool>,
}

/// Where the installer puts the daemon.
fn runtime(resources: &Path) -> Option<(PathBuf, PathBuf)> {
    // Tauri returns a \\?\ path on Windows, which Node can't load modules from.
    let res = PathBuf::from(resources.to_string_lossy().trim_start_matches(r"\\?\"));
    let exe = res.join("runtime").join("local-search-daemon.exe");
    let script = res.join("runtime").join("app").join("lsd.mjs");
    (exe.exists() && script.exists()).then_some((exe, script))
}

fn hidden(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd
}

/// Seconds to wait before starting again: longer each time it stops soon after starting.
fn delay(quick_failures: u32) -> u64 {
    (1u64 << quick_failures.min(5)).min(30)
}

fn listening(port: u16) -> bool {
    TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_millis(500)).is_ok()
}

impl Daemon {
    /// Keep a daemon running until stop(). One already on the port (a developer's) is used as is.
    pub fn supervise(&self, resources: &Path, port: u16) {
        let Some((exe, script)) = runtime(resources) else { return };
        let me = self.clone();
        std::thread::spawn(move || {
            let mut failures = 0;
            while !me.quitting.load(Ordering::SeqCst) {
                if listening(port) {
                    me.pause(Duration::from_secs(3));
                    continue;
                }
                let started = Instant::now();
                let spawned = hidden(
                    Command::new(&exe)
                        .arg(&script)
                        .args(["app", "--parent-pid", &std::process::id().to_string()])
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null()),
                )
                .spawn();
                match spawned {
                    Ok(c) => {
                        *me.child.lock().unwrap() = Some(c);
                        // stop() may have run between the check above and storing the child.
                        if me.quitting.load(Ordering::SeqCst) {
                            me.kill();
                        }
                        while me.running() {
                            std::thread::sleep(TICK);
                        }
                    }
                    Err(e) => eprintln!("daemon: {e}"),
                }
                failures = if started.elapsed() > Duration::from_secs(60) { 0 } else { failures + 1 };
                me.pause(Duration::from_secs(delay(failures)));
            }
        });
    }

    fn running(&self) -> bool {
        let mut c = self.child.lock().unwrap();
        matches!(c.as_mut().map(|c| c.try_wait()), Some(Ok(None)))
    }

    /// Sleep, but wake early for quit or restart.
    fn pause(&self, d: Duration) {
        let until = Instant::now() + d;
        while Instant::now() < until && !self.quitting.load(Ordering::SeqCst) {
            if self.hurry.swap(false, Ordering::SeqCst) {
                return;
            }
            std::thread::sleep(TICK);
        }
    }

    fn kill(&self) {
        if let Some(c) = self.child.lock().unwrap().as_mut() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }

    pub fn restart(&self) {
        self.hurry.store(true, Ordering::SeqCst);
        self.kill();
    }

    pub fn stop(&self) {
        self.quitting.store(true, Ordering::SeqCst);
        self.kill();
    }
}

pub fn pick_folder() -> Result<Option<String>, String> {
    // An invisible topmost owner keeps the dialog above the always-on-top search window.
    let script = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; \
        Add-Type -AssemblyName System.Windows.Forms; \
        $o = New-Object Windows.Forms.Form -Property @{TopMost = $true}; \
        $d = New-Object Windows.Forms.FolderBrowserDialog; \
        $d.Description = 'Choose a folder to search'; \
        if ($d.ShowDialog($o) -eq 'OK') { [Console]::Write($d.SelectedPath) }";
    let out = hidden(Command::new("powershell.exe").args(["-NoProfile", "-STA", "-Command", script]).stdin(Stdio::null()))
        .output()
        .map_err(|e| e.to_string())?;
    let path = String::from_utf8_lossy(&out.stdout).trim().trim_start_matches('\u{feff}').to_string();
    Ok((!path.is_empty()).then_some(path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn waits_longer_after_repeated_failures() {
        assert_eq!((delay(0), delay(1), delay(4), delay(5), delay(99)), (1, 2, 16, 30, 30));
    }

    #[test]
    fn no_bundled_daemon_in_dev() {
        assert!(runtime(Path::new("does-not-exist")).is_none());
        Daemon::default().supervise(Path::new("does-not-exist"), 1);
    }

    #[test]
    fn sees_whether_the_port_is_taken() {
        let l = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = l.local_addr().unwrap().port();
        assert!(listening(port));
        drop(l);
        assert!(!listening(port));
    }

    #[test]
    fn stops_a_running_child() {
        let d = Daemon::default();
        let mut cmd = if cfg!(windows) { let mut c = Command::new("ping"); c.args(["-n", "30", "127.0.0.1"]); c } else { let mut c = Command::new("sleep"); c.arg("30"); c };
        *d.child.lock().unwrap() = Some(cmd.stdout(Stdio::null()).spawn().unwrap());
        assert!(d.running());
        d.stop();
        assert!(!d.running());
    }
}
