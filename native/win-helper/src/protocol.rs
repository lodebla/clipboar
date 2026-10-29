use serde::Serialize;
use serde_json::Value;
use std::io::{self, BufRead, Write};

pub const MAX_INPUT_LINE_BYTES: usize = 8 * 1024;
pub const MAX_OUTPUT_LINE_BYTES: usize = 64 * 1024 - 1;
const MAX_SAFE_HANDLE: u64 = 9_007_199_254_740_991;
const MAX_PROCESS_ID: u64 = 2_147_483_647;

#[derive(Debug, PartialEq, Eq)]
pub enum InputLine {
    Eof,
    Line,
    TooLong,
}

/// Drain oversized lines without allocating for their discarded bytes. The
/// caller reuses the same buffer across requests; CRLF does not count as payload.
pub fn read_bounded_line<R: BufRead>(reader: &mut R, line: &mut Vec<u8>) -> io::Result<InputLine> {
    line.clear();
    let mut saw_input = false;
    let mut too_long = false;
    loop {
        let buffer = reader.fill_buf()?;
        if buffer.is_empty() {
            if !saw_input {
                return Ok(InputLine::Eof);
            }
            break;
        }
        let newline = buffer.iter().position(|&byte| byte == b'\n');
        let payload_len = newline.unwrap_or(buffer.len());
        let consumed = newline.map_or(buffer.len(), |index| index + 1);
        saw_input = true;
        if !too_long {
            let available = (MAX_INPUT_LINE_BYTES + 1).saturating_sub(line.len());
            let retained = payload_len.min(available);
            line.extend_from_slice(&buffer[..retained]);
            too_long = retained < payload_len;
        }
        reader.consume(consumed);
        if newline.is_some() {
            break;
        }
    }
    if line.last() == Some(&b'\r') {
        line.pop();
    }
    Ok(if too_long || line.len() > MAX_INPUT_LINE_BYTES {
        InputLine::TooLong
    } else {
        InputLine::Line
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PasteOperation {
    Capture,
    Validate,
    Reactivate,
    Paste,
}

#[derive(Debug, PartialEq, Eq)]
pub struct PasteRequest {
    pub id: String,
    pub op: PasteOperation,
    pub handle: Option<u64>,
    pub process_id: Option<u32>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum PasteRequestLine {
    Ignore,
    Invalid { id: String },
    Valid(PasteRequest),
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CaptureTarget {
    pub window_id: String,
    pub process_id: u32,
    pub executable_name: String,
    pub display_id: String,
    pub display_bounds: DesktopRect,
    pub caret_bounds: Option<DesktopRect>,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct PasteResponse {
    pub id: String,
    pub ok: bool,
    pub result: Value,
}

impl PasteResponse {
    pub fn success(id: String, result: Value) -> Self {
        Self { id, ok: true, result }
    }

    pub fn invalid(id: String) -> Self {
        Self { id, ok: false, result: Value::Null }
    }
}

struct CappedJson<'a>(&'a mut Vec<u8>);

impl Write for CappedJson<'_> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.0.len().saturating_add(bytes.len()) > MAX_OUTPUT_LINE_BYTES {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "JSON line exceeds limit"));
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Serialize before touching stdout so an oversized snapshot becomes one null
/// response, never a partial JSON line. The allocation is reused by the server.
pub fn write_json_line<W: Write, T: Serialize>(writer: &mut W, buffer: &mut Vec<u8>, value: &T) -> io::Result<()> {
    buffer.clear();
    if serde_json::to_writer(CappedJson(buffer), value).is_err() {
        writer.write_all(b"null\n")?;
    } else {
        writer.write_all(buffer)?;
        writer.write_all(b"\n")?;
    }
    writer.flush()
}

fn positive_integer(value: &Value, maximum: u64) -> Option<u64> {
    let integer = value.as_u64().or_else(|| {
        let number = value.as_f64()?;
        if !number.is_finite() || number.fract() != 0.0 || number < 1.0 || number > maximum as f64 {
            return None;
        }
        let integer = number as u64;
        (integer as f64 == number).then_some(integer)
    })?;
    (integer > 0 && integer <= maximum).then_some(integer)
}

pub fn parse_paste_line(line: &[u8]) -> PasteRequestLine {
    if line.len() > MAX_INPUT_LINE_BYTES {
        return PasteRequestLine::Ignore;
    }
    let Ok(value) = serde_json::from_slice::<Value>(line) else {
        return PasteRequestLine::Ignore;
    };
    let Some(object) = value.as_object() else {
        return PasteRequestLine::Ignore;
    };
    let Some(id) = object.get("id").and_then(Value::as_str) else {
        return PasteRequestLine::Ignore;
    };
    if !(1..=20).contains(&id.len()) || !id.bytes().all(|byte| byte.is_ascii_digit()) {
        return PasteRequestLine::Ignore;
    }
    let id = id.to_owned();
    if object.get("version").and_then(|value| positive_integer(value, 1)) != Some(1) {
        return PasteRequestLine::Invalid { id };
    }
    let op = match object.get("op").and_then(Value::as_str) {
        Some("capture") => PasteOperation::Capture,
        Some("validate") => PasteOperation::Validate,
        Some("reactivate") => PasteOperation::Reactivate,
        Some("paste") => PasteOperation::Paste,
        _ => return PasteRequestLine::Invalid { id },
    };
    let (handle, process_id) = if op == PasteOperation::Capture {
        (None, None)
    } else {
        let handle = object.get("handle").and_then(|value| positive_integer(value, MAX_SAFE_HANDLE));
        let process_id = object.get("processId")
            .and_then(|value| positive_integer(value, MAX_PROCESS_ID)).map(|value| value as u32);
        if handle.is_none() || process_id.is_none() {
            return PasteRequestLine::Invalid { id };
        }
        (handle, process_id)
    };
    PasteRequestLine::Valid(PasteRequest { id, op, handle, process_id })
}

pub fn format_window_id(handle: u64) -> String {
    format!("0x{handle:016X}")
}

/// Shared SourceApp limits use JavaScript UTF-16 units, not UTF-8 bytes.
pub fn truncate_utf16(value: &mut String, max_units: usize) {
    let mut units = 0;
    if let Some(boundary) = value.char_indices().find_map(|(index, character)| {
        units += character.len_utf16();
        (units > max_units).then_some(index)
    }) {
        value.truncate(boundary);
    }
}
