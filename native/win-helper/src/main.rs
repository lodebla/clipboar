#![cfg_attr(windows, windows_subsystem = "windows")]

fn main() -> std::process::ExitCode {
    // A panic must not leak paths, titles or secret bytes to stderr.
    std::panic::set_hook(Box::new(|_| {}));
    #[cfg(windows)]
    {
        let Some(mode) = clipboard_win_helper::mode::Mode::from_args(std::env::args_os().skip(1)) else {
            return std::process::ExitCode::FAILURE;
        };
        if clipboard_win_helper::runtime::run(mode).is_ok() {
            return std::process::ExitCode::SUCCESS;
        }
    }
    std::process::ExitCode::FAILURE
}
