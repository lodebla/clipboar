#![cfg(windows)]

#[path = "../src/profile_ownership.rs"]
mod profile_ownership;

use std::{
    fs,
    io::Read,
    os::windows::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

const CHILD_MODE: &str = "CLIPBOARD_PROFILE_LOCK_CHILD_MODE";
const CHILD_USER_DATA: &str = "CLIPBOARD_PROFILE_LOCK_CHILD_USER_DATA";
const CHILD_SIGNAL: &str = "CLIPBOARD_PROFILE_LOCK_CHILD_SIGNAL";

fn new_user_data() -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "clipboard-profile-ownership-{}",
        uuid::Uuid::new_v4()
    ));
    fs::create_dir_all(&path).unwrap();
    path
}

/// Independent implementation of Chromium 142's CreateFileW flags, run in another process.
fn open_chromium_lockfile(user_data: &Path) -> std::io::Result<fs::File> {
    const FILE_SHARE_READ: u32 = 0x0000_0001;
    const FILE_FLAG_DELETE_ON_CLOSE: u32 = 0x0400_0000;

    std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_DELETE_ON_CLOSE)
        .open(user_data.join("lockfile"))
}

#[test]
fn chromium_lockfile_child() {
    let Ok(mode) = std::env::var(CHILD_MODE) else {
        return;
    };
    let user_data = PathBuf::from(std::env::var_os(CHILD_USER_DATA).unwrap());
    let signal = PathBuf::from(std::env::var_os(CHILD_SIGNAL).unwrap());

    match mode.as_str() {
        "hold" => {
            let _lock = open_chromium_lockfile(&user_data).unwrap();
            fs::write(signal, b"ready").unwrap();
            let stdin = std::io::stdin();
            let mut input = stdin.lock();
            let mut byte = [0];
            let _ = input.read(&mut byte);
        }
        "probe" => {
            let result = match open_chromium_lockfile(&user_data) {
                Ok(file) => {
                    drop(file);
                    b"acquired".as_slice()
                }
                Err(_) => b"blocked".as_slice(),
            };
            fs::write(signal, result).unwrap();
        }
        _ => panic!("invalid child test mode"),
    }
}

fn spawn_child(mode: &str, user_data: &Path, signal: &Path, hold: bool) -> Child {
    Command::new(std::env::current_exe().unwrap())
        .arg("--exact")
        .arg("chromium_lockfile_child")
        .arg("--nocapture")
        .env(CHILD_MODE, mode)
        .env(CHILD_USER_DATA, user_data)
        .env(CHILD_SIGNAL, signal)
        .stdin(if hold { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap()
}

fn wait_for_signal(child: &mut Child, signal: &Path) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if let Ok(bytes) = fs::read(signal) {
            if bytes == b"ready" || bytes == b"acquired" || bytes == b"blocked" {
                return;
            }
        }
        if let Some(status) = child.try_wait().unwrap() {
            panic!("lock child exited before signaling: {status}");
        }
        thread::sleep(Duration::from_millis(10));
    }
    panic!("timed out waiting for lock child");
}

fn probe(user_data: &Path, signal: &Path) -> &'static str {
    let mut child = spawn_child("probe", user_data, signal, false);
    wait_for_signal(&mut child, signal);
    let result = fs::read(signal).unwrap();
    assert!(child.wait().unwrap().success());
    if result == b"acquired" {
        "acquired"
    } else {
        assert_eq!(result, b"blocked");
        "blocked"
    }
}

#[test]
fn legacy_chromium_process_blocks_tauri_acquisition_until_it_exits() {
    let user_data = new_user_data();
    let ready = user_data.join("child-ready");
    let mut child = spawn_child("hold", &user_data, &ready, true);
    wait_for_signal(&mut child, &ready);

    let error = profile_ownership::acquire(&user_data).err().unwrap();
    assert_eq!(error.code(), "PROFILE_IN_USE");

    drop(child.stdin.take());
    assert!(child.wait().unwrap().success());
    let guard = profile_ownership::acquire(&user_data).unwrap();
    drop(guard);
    fs::remove_dir_all(user_data).unwrap();
}

#[test]
fn tauri_guard_blocks_a_separate_legacy_chromium_process_and_releases_on_drop() {
    let user_data = new_user_data();
    let signal = user_data.join("child-result");
    let guard = profile_ownership::acquire(&user_data).unwrap();

    assert_eq!(probe(&user_data, &signal), "blocked");
    fs::remove_file(&signal).unwrap();
    drop(guard);
    assert_eq!(probe(&user_data, &signal), "acquired");
    fs::remove_dir_all(user_data).unwrap();
}
