use clipboard_win_helper::protocol::{
    format_window_id, parse_paste_line, read_bounded_line, truncate_utf16, write_json_line,
    CaptureTarget, DesktopRect, InputLine, PasteOperation, PasteRequestLine, PasteResponse,
    MAX_INPUT_LINE_BYTES, MAX_OUTPUT_LINE_BYTES,
};
use serde_json::{json, Value};
use std::io::{BufReader, Cursor};

#[test]
fn request_ids_are_one_to_twenty_ascii_digits_and_invalid_ids_get_no_reply() {
    for id in ["0", "1", "12345678901234567890"] {
        assert!(matches!(parse_paste_line(serde_json::to_string(&json!({"version":1,"id":id,"op":"capture"})).unwrap().as_bytes()),
            PasteRequestLine::Valid(request) if request.id == id));
    }
    for id in [json!(""), json!("123456789012345678901"), json!("１２"), json!("1\n"), json!(12), Value::Null] {
        assert_eq!(parse_paste_line(serde_json::to_string(&json!({"version":1,"id":id,"op":"capture"})).unwrap().as_bytes()), PasteRequestLine::Ignore);
    }
    for bytes in [b"not-json".as_slice(), b"[]", b"{}"] {
        assert_eq!(parse_paste_line(bytes), PasteRequestLine::Ignore);
    }
}

#[test]
fn target_operations_validate_version_and_safe_integer_handle_pid_bounds() {
    for op in ["validate", "reactivate", "paste"] {
        let line = format!(r#"{{"version":1,"id":"7","op":"{op}","handle":9007199254740991,"processId":2147483647}}"#);
        let PasteRequestLine::Valid(request) = parse_paste_line(line.as_bytes()) else { panic!("expected valid request") };
        assert_eq!(request.handle, Some(9_007_199_254_740_991));
        assert_eq!(request.process_id, Some(2_147_483_647));
    }
    for (handle, pid) in [
        (json!(0), json!(1)), (json!(-1), json!(1)), (json!(9007199254740992u64), json!(1)),
        (json!(1.5), json!(1)), (json!("1"), json!(1)), (json!(1), json!(0)),
        (json!(1), json!(-1)), (json!(1), json!(2147483648u64)), (json!(1), json!(1.5)),
        (json!(1), json!("1")), (Value::Null, json!(1)), (json!(1), Value::Null),
    ] {
        let line = serde_json::to_vec(&json!({"version":1,"id":"7","op":"paste","handle":handle,"processId":pid})).unwrap();
        assert_eq!(parse_paste_line(&line), PasteRequestLine::Invalid { id: "7".into() });
    }
    for version in [json!(0), json!(2), json!(1.5), json!("1"), Value::Null] {
        let line = serde_json::to_vec(&json!({"version":version,"id":"8","op":"capture"})).unwrap();
        assert_eq!(parse_paste_line(&line), PasteRequestLine::Invalid { id: "8".into() });
    }
    assert_eq!(parse_paste_line(br#"{"version":1,"id":"9","op":"other"}"#), PasteRequestLine::Invalid { id: "9".into() });
    assert!(matches!(parse_paste_line(br#"{"version":1.0,"id":"1","op":"capture"}"#),
        PasteRequestLine::Valid(request) if request.op == PasteOperation::Capture));
}

#[test]
fn input_caps_preserve_stream_alignment_crlf_eof_and_bounded_allocations() {
    let mut exact = br#"{"version":1,"id":"1","op":"capture"}"#.to_vec();
    exact.resize(MAX_INPUT_LINE_BYTES, b' ');
    assert!(matches!(parse_paste_line(&exact), PasteRequestLine::Valid(_)));
    let mut bytes = exact.clone();
    bytes.extend_from_slice(b" \nnot-json\n");
    bytes.extend_from_slice(&exact);
    bytes.extend_from_slice(b"\r\nlast");
    let mut input = BufReader::with_capacity(7, Cursor::new(bytes));
    let mut line = Vec::new();
    assert_eq!(read_bounded_line(&mut input, &mut line).unwrap(), InputLine::TooLong);
    assert!(line.len() <= MAX_INPUT_LINE_BYTES + 1);
    assert_eq!(parse_paste_line(&line), PasteRequestLine::Ignore);
    assert_eq!(read_bounded_line(&mut input, &mut line).unwrap(), InputLine::Line);
    assert_eq!(line, b"not-json");
    assert_eq!(read_bounded_line(&mut input, &mut line).unwrap(), InputLine::Line);
    assert_eq!(line, exact);
    assert_eq!(read_bounded_line(&mut input, &mut line).unwrap(), InputLine::Line);
    assert_eq!(line, b"last");
    assert_eq!(read_bounded_line(&mut input, &mut line).unwrap(), InputLine::Eof);
}

#[test]
fn capture_serialization_exactly_matches_v1_with_fixed_uppercase_hwnd_and_null_caret() {
    let capture = CaptureTarget {
        window_id: format_window_id(0xabcdef), process_id: 42, executable_name: "editor.exe".into(),
        display_id: r"\\.\DISPLAY1".into(),
        display_bounds: DesktopRect { x: -1920, y: 0, width: 1920, height: 1080 }, caret_bounds: None,
    };
    let value = serde_json::to_value(capture).unwrap();
    assert_eq!(value, json!({"windowId":"0x0000000000ABCDEF","processId":42,"executableName":"editor.exe",
        "displayId":r"\\.\DISPLAY1","displayBounds":{"x":-1920,"y":0,"width":1920,"height":1080},"caretBounds":null}));
    assert_eq!(format_window_id(1), "0x0000000000000001");
    let response = PasteResponse::success("7".into(), value.clone());
    assert_eq!(serde_json::to_value(response).unwrap(), json!({"id":"7","ok":true,"result":value}));
    assert_eq!(serde_json::to_value(PasteResponse::invalid("8".into())).unwrap(), json!({"id":"8","ok":false,"result":null}));
}

#[test]
fn output_cap_is_a_single_json_line_and_oversized_values_never_emit_partial_json() {
    let mut output = Vec::new();
    let mut buffer = Vec::new();
    write_json_line(&mut output, &mut buffer, &"a".repeat(MAX_OUTPUT_LINE_BYTES - 2)).unwrap();
    assert_eq!(output.len(), 64 * 1024);
    assert_eq!(output.last(), Some(&b'\n'));
    output.clear();
    write_json_line(&mut output, &mut buffer, &"a".repeat(MAX_OUTPUT_LINE_BYTES - 1)).unwrap();
    assert_eq!(output, b"null\n");
    write_json_line(&mut output, &mut buffer, &json!({"id":"1","ok":true,"result":false})).unwrap();
    assert_eq!(output, b"null\n{\"id\":\"1\",\"ok\":true,\"result\":false}\n");
}

#[test]
fn source_app_limits_count_utf16_units_without_splitting_surrogate_pairs() {
    let mut name = format!("{}😀tail", "n".repeat(158));
    truncate_utf16(&mut name, 160);
    assert_eq!(name, format!("{}😀", "n".repeat(158)));
    let mut title = format!("{}😀", "t".repeat(511));
    truncate_utf16(&mut title, 512);
    assert_eq!(title, "t".repeat(511));
}
