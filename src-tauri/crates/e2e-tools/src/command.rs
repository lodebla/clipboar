//! The `batches` section: explicit history commands.
//!
//! Commands mirror the application's history operations. The JSON shape is the one
//! the TypeScript harness used for `DesktopHistoryCommand`: a kebab-case `type` and
//! camelCase fields. Each inner array of `batches` is one atomic transaction.
//!
//! | `type`            | fields                                        |
//! |-------------------|-----------------------------------------------|
//! | `add`             | `item` (a clip, see [`ITEM_FIELDS`])          |
//! | `delete`          | `ids`, or `all: true` to clear the history    |
//! | `set-pinned`      | `id`, `isPinned`                              |
//! | `set-language`    | `id`, `language`                              |
//! | `set-ocr-text`    | `id`, `text`                                  |
//! | `replace-content` | `id`, `content`                               |
//! | `set-snippet-tag` | `id`, `tag` (a string or `null`)              |
//! | `assign-slot`     | `slot` (1-9), `itemId`, `replace`             |
//! | `remove-slot`     | `slot` (1-9)                                  |
//!
//! `restore` is not available: undo tokens only exist after a commit.
use crate::spec::redact;
use desktop_contracts::{ClipboardItem, HistoryCommand, validation::parse_sync_clip_item};
use serde::Deserialize;
use serde_json::Value;

/// The fields a clip of an `add` command may have.
pub const ITEM_FIELDS: &[&str] = &[
    "id",
    "positionId",
    "timestamp",
    "type",
    "content",
    "language",
    "isPinned",
    "source",
    "searchableText",
    "ocrText",
    "files",
    "sourceApp",
    "snippetTag",
    "customCategory",
    "exclusiveCategory",
    "sourceContext",
];

fn quoted(names: &[&str]) -> String {
    names
        .iter()
        .map(|name| format!("`{name}`"))
        .collect::<Vec<_>>()
        .join(", ")
}

/// Validates the clip of an `add` command against the application's clip rules.
pub fn parse_item(value: &Value) -> Result<ClipboardItem, String> {
    let object = value
        .as_object()
        .ok_or_else(|| "a clip must be an object".to_owned())?;
    if let Some(key) = object.keys().find(|key| !ITEM_FIELDS.contains(&key.as_str())) {
        return Err(format!(
            "unknown field `{key}`, expected one of {}",
            quoted(ITEM_FIELDS)
        ));
    }
    ClipboardItem::deserialize(value).map_err(|error| redact(&error.to_string()))?;
    parse_sync_clip_item(value).ok_or_else(|| {
        "the clip fails the application's clip validation (`source` must be `desktop` or \
         `extension`, ids must not be blank, file clips need `files` whose paths joined by \
         newlines equal `content`, `timestamp` must be finite and not negative)"
            .to_owned()
    })
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum RawCommand {
    Add {
        item: Value,
    },
    Delete {
        ids: Vec<String>,
        #[serde(default)]
        all: bool,
    },
    SetPinned {
        id: String,
        is_pinned: bool,
    },
    SetLanguage {
        id: String,
        language: String,
    },
    SetOcrText {
        id: String,
        text: String,
    },
    ReplaceContent {
        id: String,
        content: String,
    },
    SetSnippetTag {
        id: String,
        tag: Value,
    },
    AssignSlot {
        slot: u8,
        item_id: String,
        replace: bool,
    },
    RemoveSlot {
        slot: u8,
    },
}

fn slot(slot: u8) -> Result<u8, String> {
    if (1..=9).contains(&slot) {
        Ok(slot)
    } else {
        Err("`slot` must be between 1 and 9".into())
    }
}

/// Parses one command of a batch.
pub fn parse_command(value: &Value) -> Result<HistoryCommand, String> {
    if !value.is_object() {
        return Err("a command must be an object".into());
    }
    if value.get("type").and_then(Value::as_str) == Some("restore") {
        return Err("`restore` is not supported: undo tokens only exist after a commit".into());
    }
    Ok(
        match RawCommand::deserialize(value).map_err(|error| redact(&error.to_string()))? {
            RawCommand::Add { item } => {
                HistoryCommand::Put(parse_item(&item).map_err(|error| format!("item: {error}"))?)
            }
            RawCommand::Delete { ids, all: true } if ids.is_empty() => HistoryCommand::Clear,
            RawCommand::Delete { all: true, .. } => {
                return Err("`ids` must be empty when `all` is true".into());
            }
            RawCommand::Delete { ids, all: false } => HistoryCommand::Delete(ids),
            RawCommand::SetPinned { id, is_pinned } => HistoryCommand::SetPinned {
                id,
                pinned: is_pinned,
            },
            RawCommand::SetLanguage { id, language } => {
                HistoryCommand::UpdateLanguage { id, language }
            }
            RawCommand::SetOcrText { id, text } => HistoryCommand::SetOcrText { id, text },
            RawCommand::ReplaceContent { id, content } => {
                HistoryCommand::ReplaceContent { id, content }
            }
            RawCommand::SetSnippetTag { id, tag } => HistoryCommand::SetSnippetTag {
                id,
                tag: match tag {
                    Value::Null => None,
                    Value::String(tag) => Some(tag),
                    _ => return Err("`tag` must be a string or null".into()),
                },
            },
            RawCommand::AssignSlot {
                slot: number,
                item_id,
                replace,
            } => HistoryCommand::AssignQuickSlot {
                slot: slot(number)?,
                item_id,
                replace,
            },
            RawCommand::RemoveSlot { slot: number } => {
                HistoryCommand::RemoveQuickSlot(slot(number)?)
            }
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn text(id: &str) -> Value {
        json!({"id": id, "timestamp": 1000, "type": "text", "content": "hello", "isPinned": false, "source": "desktop"})
    }

    #[test]
    fn parses_every_command_type() {
        for (command, expected) in [
            (json!({"type": "add", "item": text("a")}), "Put"),
            (json!({"type": "delete", "ids": ["a"]}), "Delete"),
            (json!({"type": "delete", "ids": [], "all": true}), "Clear"),
            (json!({"type": "set-pinned", "id": "a", "isPinned": true}), "SetPinned"),
            (json!({"type": "set-language", "id": "a", "language": "rust"}), "UpdateLanguage"),
            (json!({"type": "set-ocr-text", "id": "a", "text": "t"}), "SetOcrText"),
            (json!({"type": "replace-content", "id": "a", "content": "c"}), "ReplaceContent"),
            (json!({"type": "set-snippet-tag", "id": "a", "tag": null}), "SetSnippetTag"),
            (json!({"type": "set-snippet-tag", "id": "a", "tag": "sig"}), "SetSnippetTag"),
            (json!({"type": "assign-slot", "slot": 3, "itemId": "a", "replace": true}), "AssignQuickSlot"),
            (json!({"type": "remove-slot", "slot": 9}), "RemoveQuickSlot"),
        ] {
            let parsed = parse_command(&command).unwrap_or_else(|error| panic!("{command}: {error}"));
            assert!(format!("{parsed:?}").starts_with(expected), "{command}: {parsed:?}");
        }
    }

    #[test]
    fn rejects_malformed_commands_without_echoing_values() {
        for (command, expected) in [
            (json!({"type": "restore", "id": "a"}), "undo tokens"),
            (json!({"type": "explode"}), "unknown variant `explode`"),
            (json!({"type": "set-pinned", "id": "a"}), "missing field `isPinned`"),
            (json!({"type": "set-pinned", "id": "a", "isPinned": "hunter2"}), "invalid type: string, expected a boolean"),
            (json!({"type": "delete", "ids": ["a"], "all": true}), "`ids` must be empty"),
            (json!({"type": "delete", "ids": ["a"], "extra": 1}), "unknown field `extra`"),
            (json!({"type": "set-snippet-tag", "id": "a"}), "missing field `tag`"),
            (json!({"type": "set-snippet-tag", "id": "a", "tag": 5}), "string or null"),
            (json!({"type": "assign-slot", "slot": 0, "itemId": "a", "replace": false}), "between 1 and 9"),
            (json!({"type": "remove-slot", "slot": 10}), "between 1 and 9"),
            (json!({"type": "add", "item": {"id": "a"}}), "item: missing field"),
            (json!({"type": "add", "item": {"zzz": 1}}), "item: unknown field `zzz`"),
            (json!({"type": "add", "item": {"id": "a", "timestamp": 1, "type": "text", "content": "c", "isPinned": false, "source": "phone"}}), "clip validation"),
            (json!("set-pinned"), "a command must be an object"),
        ] {
            let error = parse_command(&command).unwrap_err();
            assert!(error.contains(expected), "{command}: {error}");
            assert!(!error.contains("hunter2"), "{error}");
        }
    }

    #[test]
    fn file_clips_need_matching_entries() {
        let file = json!({
            "id": "file-e2e", "timestamp": 5, "type": "file", "content": "/tmp/relazione  città.txt",
            "isPinned": false, "source": "desktop",
            "files": [{"path": "/tmp/relazione  città.txt", "name": "relazione  città.txt", "size": 12, "extension": "txt"}],
            "sourceApp": {"name": "File manager fixture", "executable": "/usr/bin/file-manager-fixture"},
        });
        parse_item(&file).unwrap();
        let mut mismatch = file.clone();
        mismatch["content"] = json!("/tmp/other.txt");
        assert!(parse_item(&mismatch).unwrap_err().contains("clip validation"));
    }
}
