//! `seed-profile`: writes a real profile for the E2E and performance harnesses.
//! Run `seed-profile --help`.
use desktop_e2e_tools::cli::{Streams, run};
use std::process::ExitCode;

fn main() -> ExitCode {
    let (mut stdin, mut stdout, mut stderr) = (
        std::io::stdin().lock(),
        std::io::stdout().lock(),
        std::io::stderr().lock(),
    );
    ExitCode::from(run(
        std::env::args_os().skip(1),
        Streams {
            stdin: &mut stdin,
            stdout: &mut stdout,
            stderr: &mut stderr,
        },
    ))
}
