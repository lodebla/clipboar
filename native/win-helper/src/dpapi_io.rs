use std::io::{self, Read, Write};

use base64::{engine::general_purpose::STANDARD, Engine};

use crate::mode::DpapiOperation;
use crate::protocol::{MAX_INPUT_LINE_BYTES, MAX_OUTPUT_LINE_BYTES};

pub const DESKTOP_LINK_ENTROPY: &[u8] = b"clipboard-manager/desktop-link/v1";

/// One-shot modes consume through EOF, accepting one optional terminal CRLF but
/// no second command. Limit the read itself, not just the decoded allocation.
pub fn read_input<R: Read>(reader: &mut R) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::with_capacity(1024);
    reader.take((MAX_INPUT_LINE_BYTES + 3) as u64).read_to_end(&mut bytes)?;
    if bytes.ends_with(b"\n") {
        bytes.pop();
        if bytes.ends_with(b"\r") {
            bytes.pop();
        }
    }
    if bytes.len() > MAX_INPUT_LINE_BYTES || bytes.contains(&b'\n') || bytes.contains(&b'\r') {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "Invalid input framing"));
    }
    Ok(bytes)
}

pub fn run<R: Read, W: Write>(operation: DpapiOperation, input: &mut R, output: &mut W) -> io::Result<()> {
    run_with(operation, input, output, |operation, bytes| match operation {
        DpapiOperation::Protect => native_dpapi::protect(bytes, DESKTOP_LINK_ENTROPY),
        DpapiOperation::Unprotect => native_dpapi::unprotect(bytes, DESKTOP_LINK_ENTROPY),
    })
}

fn run_with<R: Read, W: Write>(
    operation: DpapiOperation,
    input: &mut R,
    output: &mut W,
    transform: impl FnOnce(DpapiOperation, &[u8]) -> io::Result<Vec<u8>>,
) -> io::Result<()> {
    let encoded = read_input(input)?;
    let decoded = STANDARD.decode(encoded)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "Invalid base64"))?;
    let transformed = transform(operation, &decoded)?;
    let encoded = STANDARD.encode(transformed);
    if encoded.len() > MAX_OUTPUT_LINE_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "DPAPI output exceeds limit"));
    }
    output.write_all(encoded.as_bytes())?;
    output.write_all(b"\n")?;
    output.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn one_shot_dpapi_decodes_input_and_emits_only_base64_line() {
        for operation in [DpapiOperation::Protect, DpapiOperation::Unprotect] {
            let mut output = Vec::new();
            run_with(operation, &mut Cursor::new(b"AP/wn5iA\r\n"), &mut output, |received, bytes| {
                assert_eq!(received, operation);
                assert_eq!(bytes, b"\0\xff\xf0\x9f\x98\x80");
                Ok(b"protected\0bytes".to_vec())
            }).unwrap();
            assert_eq!(output, b"cHJvdGVjdGVkAGJ5dGVz\n");
        }
    }

    #[test]
    fn invalid_base64_and_extra_commands_never_reach_dpapi_or_stdout() {
        for input in [b"bad!".as_slice(), b"AA==\nAA==", b"AA==\r", b"AA==\n\n"] {
            let mut output = Vec::new();
            assert!(run_with(DpapiOperation::Protect, &mut Cursor::new(input), &mut output, |_, _| {
                panic!("invalid input reached DPAPI")
            }).is_err());
            assert!(output.is_empty());
        }
    }

    #[test]
    fn input_and_output_caps_fail_without_truncation_or_partial_output() {
        let exact = vec![b'A'; MAX_INPUT_LINE_BYTES];
        assert_eq!(read_input(&mut Cursor::new(&exact)).unwrap(), exact);
        assert!(read_input(&mut Cursor::new(vec![b'A'; MAX_INPUT_LINE_BYTES + 1])).is_err());
        let mut output = Vec::new();
        assert!(run_with(DpapiOperation::Protect, &mut Cursor::new(b"AA=="), &mut output, |_, _| {
            Ok(vec![0; MAX_OUTPUT_LINE_BYTES])
        }).is_err());
        assert!(output.is_empty());
        assert!(run_with(DpapiOperation::Protect, &mut Cursor::new(b"AA=="), &mut output, |_, _| {
            Err(io::Error::other("unavailable"))
        }).is_err());
        assert!(output.is_empty());
    }

    #[cfg(not(windows))]
    #[test]
    fn portable_framing_does_not_make_dpapi_available_off_windows() {
        assert_eq!(run(DpapiOperation::Protect, &mut Cursor::new(b"AA=="), &mut Vec::new())
            .unwrap_err().kind(), io::ErrorKind::Unsupported);
    }
}
