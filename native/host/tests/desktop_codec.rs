use clipboard_manager_host::{json, mailbox};
use serde_json::Value;
#[test]
fn pretty_writer_shares_js_number_order_and_utf16_escaping() {
    let value =
        json::parse(br#"{"b":-0.0,"10":1.0,"2":["\ud800","\ufdd0",{},[]],"a":1e21}"#).unwrap();
    assert_eq!(
        String::from_utf8(json::pretty_bytes(&value)).unwrap(),
        "{\n  \"2\": [\n    \"\\ud800\",\n    \"\u{fdd0}\",\n    {},\n    []\n  ],\n  \"10\": 1,\n  \"b\": 0,\n  \"a\": 1e+21\n}"
    );
    let mut encoded = Vec::new();
    json::append_string(value["2"][0].as_str().unwrap(), &mut encoded);
    assert_eq!(encoded, br#""\ud800""#);
}
#[test]
fn shared_admission_lock_holds_for_closure_and_releases_on_error() {
    let root = std::env::temp_dir().join(format!("desktop-lock-{}", std::process::id()));
    let result: Result<Value, _> = mailbox::with_admission_lock(&root, || {
        assert!(root.join(".admission.lock").exists());
        Err(mailbox::MailboxError::Busy)
    });
    assert!(result.is_err());
    assert!(!root.join(".admission.lock").exists());
    std::fs::remove_dir_all(root).unwrap();
}
