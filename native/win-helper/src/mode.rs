use std::ffi::OsString;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DpapiOperation {
    Protect,
    Unprotect,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Paste,
    Clipboard { owner_pid: u32 },
    WriteFiles,
    Dpapi(DpapiOperation),
}

impl Mode {
    pub fn from_args(mut args: impl Iterator<Item = OsString>) -> Option<Self> {
        let command = args.next()?;
        let mode = match command.to_str()? {
            "paste" => Self::Paste,
            "write-files" => Self::WriteFiles,
            "clipboard" => {
                if args.next()?.to_str()? != "--owner-pid" {
                    return None;
                }
                let pid = args.next()?;
                let pid = pid.to_str()?;
                if pid.is_empty() || !pid.bytes().all(|byte| byte.is_ascii_digit()) {
                    return None;
                }
                let owner_pid = pid.parse::<u32>().ok()?;
                if owner_pid == 0 {
                    return None;
                }
                Self::Clipboard { owner_pid }
            }
            "dpapi" => Self::Dpapi(match args.next()?.to_str()? {
                "protect" => DpapiOperation::Protect,
                "unprotect" => DpapiOperation::Unprotect,
                _ => return None,
            }),
            _ => return None,
        };
        args.next().is_none().then_some(mode)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mode(args: &[&str]) -> Option<Mode> {
        Mode::from_args(args.iter().map(OsString::from))
    }

    #[test]
    fn accepts_only_documented_modes_and_exact_arguments() {
        assert_eq!(mode(&["paste"]), Some(Mode::Paste));
        assert_eq!(mode(&["clipboard", "--owner-pid", "42"]), Some(Mode::Clipboard { owner_pid: 42 }));
        assert_eq!(mode(&["write-files"]), Some(Mode::WriteFiles));
        assert_eq!(mode(&["dpapi", "protect"]), Some(Mode::Dpapi(DpapiOperation::Protect)));
        assert_eq!(mode(&["dpapi", "unprotect"]), Some(Mode::Dpapi(DpapiOperation::Unprotect)));
        for args in [
            vec![], vec!["unknown"], vec!["paste", "extra"], vec!["write-files", "extra"],
            vec!["clipboard"], vec!["clipboard", "--owner-pid", "0"],
            vec!["clipboard", "--owner-pid", "-1"], vec!["clipboard", "--owner-pid", "+1"],
            vec!["clipboard", "--owner-pid", "4294967296"], vec!["clipboard", "--owner-pid", "1", "extra"],
            vec!["dpapi"], vec!["dpapi", "Protect"], vec!["dpapi", "unprotect", "extra"],
        ] {
            assert_eq!(mode(&args), None, "{args:?}");
        }
    }
}
