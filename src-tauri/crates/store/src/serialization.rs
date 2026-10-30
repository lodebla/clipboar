//! Streaming JSON.stringify-compatible records. Large catalogs never become Value trees.
use crate::{order::JsonOrder, types::*};
use desktop_contracts::{DesktopResult, HistoryCatalogEntry};
use desktop_crypto::RecordType;
use indexmap::IndexMap;
use serde::{
    Serialize, Serializer,
    ser::{SerializeMap, SerializeSeq, SerializeStruct},
};
use serde_json::{
    Value,
    ser::{Formatter, PrettyFormatter},
};
use sha2::{Digest, Sha256};
use std::io::{self, BufWriter, Write};

struct JsFormatter<F> {
    layout: F,
    scratch: Vec<u8>,
}
macro_rules! js_number {
    ($method:ident, $ty:ty) => {
        fn $method<W: ?Sized + Write>(&mut self, writer: &mut W, value: $ty) -> io::Result<()> {
            writer.write_all(ryu_js::Buffer::new().format(value as f64).as_bytes())
        }
    };
}
macro_rules! layout_method {
    ($method:ident) => {
        fn $method<W: ?Sized + Write>(&mut self, writer: &mut W) -> io::Result<()> {
            self.layout.$method(writer)
        }
    };
    ($method:ident, $arg:ident: $ty:ty) => {
        fn $method<W: ?Sized + Write>(&mut self, writer: &mut W, $arg: $ty) -> io::Result<()> {
            self.layout.$method(writer, $arg)
        }
    };
}
impl<F: Formatter> Formatter for JsFormatter<F> {
    js_number!(write_i8, i8);
    js_number!(write_i16, i16);
    js_number!(write_i32, i32);
    js_number!(write_i64, i64);
    js_number!(write_i128, i128);
    js_number!(write_u8, u8);
    js_number!(write_u16, u16);
    js_number!(write_u32, u32);
    js_number!(write_u64, u64);
    js_number!(write_u128, u128);
    js_number!(write_f32, f32);
    js_number!(write_f64, f64);
    fn write_string_fragment<W: ?Sized + Write>(
        &mut self,
        writer: &mut W,
        fragment: &str,
    ) -> io::Result<()> {
        if !fragment.contains('\u{FDD0}') {
            return writer.write_all(fragment.as_bytes());
        }
        self.scratch.clear();
        clipboard_manager_host::json::append_string(fragment, &mut self.scratch);
        writer.write_all(&self.scratch[1..self.scratch.len() - 1])
    }
    layout_method!(begin_array);
    layout_method!(end_array);
    layout_method!(begin_array_value, first: bool);
    layout_method!(end_array_value);
    layout_method!(begin_object);
    layout_method!(end_object);
    layout_method!(begin_object_key, first: bool);
    layout_method!(end_object_key);
    layout_method!(begin_object_value);
    layout_method!(end_object_value);
}

struct DigestWriter<W> {
    writer: W,
    hash: Sha256,
    bytes: usize,
}
impl<W: Write> Write for DigestWriter<W> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let written = self.writer.write(bytes)?;
        self.hash.update(&bytes[..written]);
        self.bytes += written;
        Ok(written)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.writer.flush()
    }
}
fn write_json<T: ?Sized + Serialize, W: Write, F: Formatter>(
    writer: W,
    body: &T,
    layout: F,
) -> DesktopResult<GenerationFileDigest> {
    let digest = DigestWriter {
        writer,
        hash: Sha256::new(),
        bytes: 0,
    };
    let mut buffered = BufWriter::with_capacity(64 * 1024, digest);
    body.serialize(&mut serde_json::Serializer::with_formatter(
        &mut buffered,
        JsFormatter {
            layout,
            scratch: Vec::new(),
        },
    ))?;
    buffered.write_all(b"\n")?;
    buffered.flush()?;
    let digest = buffered.into_inner().map_err(|error| error.into_error())?;
    Ok(GenerationFileDigest {
        sha256: format!("{:x}", digest.hash.finalize()),
        byte_length: digest.bytes,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Authentication<'a> {
    profile_id: &'a str,
    record_type: RecordType,
    record_id: &'a str,
    object_revision: &'a str,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PlainEnvelope<'a, T: ?Sized> {
    schema_version: u32,
    mode: &'static str,
    authentication: Authentication<'a>,
    body: &'a T,
}
pub(crate) fn write_plain<T: ?Sized + Serialize, W: Write>(
    writer: W,
    profile_id: &str,
    record_type: RecordType,
    record_id: &str,
    revision: &str,
    body: &T,
) -> DesktopResult<GenerationFileDigest> {
    write_json(
        writer,
        &PlainEnvelope {
            schema_version: 1,
            mode: "none",
            authentication: Authentication {
                profile_id,
                record_type,
                record_id,
                object_revision: revision,
            },
            body,
        },
        serde_json::ser::CompactFormatter,
    )
}
pub(crate) fn documents_digest(documents: &[StoredSearchDocument]) -> String {
    write_json(io::sink(), documents, PrettyFormatter::with_indent(b"  "))
        .expect("validated search documents serialize into an infallible sink")
        .sha256
}

// JS enumerates canonical uint32 keys first, independent of insertion order.
fn numeric_key(key: &str) -> Option<u32> {
    if key.is_empty()
        || key.len() > 1 && key.starts_with('0')
        || !key.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    key.parse::<u32>().ok().filter(|n| *n != u32::MAX)
}
fn map_entries<T, E>(
    map: &IndexMap<String, T>,
    mut emit: impl FnMut(&str, &T) -> Result<(), E>,
) -> Result<(), E> {
    if map.keys().any(|key| numeric_key(key).is_some()) {
        let mut numeric: Vec<_> = map
            .iter()
            .filter_map(|(k, v)| numeric_key(k).map(|n| (n, k, v)))
            .collect();
        numeric.sort_unstable_by_key(|(n, _, _)| *n);
        for (_, key, value) in numeric {
            emit(key, value)?;
        }
        for (key, value) in map {
            if numeric_key(key).is_none() {
                emit(key, value)?;
            }
        }
    } else {
        for (key, value) in map {
            emit(key, value)?;
        }
    }
    Ok(())
}
struct JsMap<'a, T>(&'a IndexMap<String, T>);
impl<T: Serialize> Serialize for JsMap<'_, T> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(self.0.len()))?;
        map_entries(self.0, |key, value| map.serialize_entry(key, value))?;
        map.end()
    }
}
struct JsValue<'a>(&'a Value);
impl Serialize for JsValue<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self.0 {
            Value::Array(values) => {
                let mut seq = serializer.serialize_seq(Some(values.len()))?;
                for value in values {
                    seq.serialize_element(&JsValue(value))?;
                }
                seq.end()
            }
            Value::Object(values) => {
                let mut map = serializer.serialize_map(Some(values.len()))?;
                if values.keys().any(|key| numeric_key(key).is_some()) {
                    let mut numeric: Vec<_> = values
                        .iter()
                        .filter_map(|(k, v)| numeric_key(k).map(|n| (n, k, v)))
                        .collect();
                    numeric.sort_unstable_by_key(|(n, _, _)| *n);
                    for (_, key, value) in numeric {
                        map.serialize_entry(key, &JsValue(value))?;
                    }
                    for (key, value) in values {
                        if numeric_key(key).is_none() {
                            map.serialize_entry(key, &JsValue(value))?;
                        }
                    }
                } else {
                    for (key, value) in values {
                        map.serialize_entry(key, &JsValue(value))?;
                    }
                }
                map.end()
            }
            value => value.serialize(serializer),
        }
    }
}
struct ValueMap<'a>(&'a IndexMap<String, Value>);
impl Serialize for ValueMap<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(self.0.len()))?;
        map_entries(self.0, |key, value| {
            map.serialize_entry(key, &JsValue(value))
        })?;
        map.end()
    }
}
struct Nested<'a, T: ?Sized>(&'a T, Option<&'a JsonOrder>);
impl<T: ?Sized + Serialize> Serialize for Nested<'_, T> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self.1 {
            Some(order) => {
                // Only optional nested metadata needs a small ordered projection;
                // the full entry, catalog, search documents and registers stream.
                let value =
                    order.apply(serde_json::to_value(self.0).map_err(serde::ser::Error::custom)?);
                JsValue(&value).serialize(serializer)
            }
            None => self.0.serialize(serializer),
        }
    }
}
const ENTRY_FIELDS: &[&str] = &[
    "id",
    "positionId",
    "timestamp",
    "type",
    "language",
    "isPinned",
    "source",
    "customCategory",
    "exclusiveCategory",
    "sourceContext",
    "ocrText",
    "files",
    "sourceApp",
    "snippetTag",
    "preview",
    "hasPayload",
    "thumbnailState",
    "thumbnailRetryAt",
];
struct OrderedEntry<'a> {
    entry: &'a HistoryCatalogEntry,
    order: Option<&'a JsonOrder>,
}
impl OrderedEntry<'_> {
    fn field<M: SerializeMap>(
        &self,
        map: &mut M,
        key: &str,
        order: Option<&JsonOrder>,
    ) -> Result<bool, M::Error> {
        let entry = self.entry;
        macro_rules! optional {
            ($field:ident) => {
                match &entry.$field {
                    Some(value) => map.serialize_entry(key, &Nested(value, order))?,
                    None => return Ok(false),
                }
            };
        }
        match key {
            "id" => map.serialize_entry(key, &entry.id)?,
            "positionId" => optional!(position_id),
            "timestamp" => map.serialize_entry(key, &entry.timestamp)?,
            "type" => map.serialize_entry(key, &entry.clip_type)?,
            "language" => optional!(language),
            "isPinned" => map.serialize_entry(key, &entry.is_pinned)?,
            "source" => map.serialize_entry(key, &entry.source)?,
            "customCategory" => optional!(custom_category),
            "exclusiveCategory" => optional!(exclusive_category),
            "sourceContext" => optional!(source_context),
            "ocrText" => optional!(ocr_text),
            "files" => optional!(files),
            "sourceApp" => optional!(source_app),
            "snippetTag" => optional!(snippet_tag),
            "preview" => map.serialize_entry(key, &entry.preview)?,
            "hasPayload" => map.serialize_entry(key, &entry.has_payload)?,
            "thumbnailState" => map.serialize_entry(key, &entry.thumbnail_state)?,
            "thumbnailRetryAt" => optional!(thumbnail_retry_at),
            _ => return Ok(false),
        }
        Ok(true)
    }
}
impl Serialize for OrderedEntry<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let Some(JsonOrder::Object { fields, extras }) = self.order else {
            return self.entry.serialize(serializer);
        };
        let mut map = serializer.serialize_map(None)?;
        let mut emitted = 0u32;
        let mut emit = |key: &str, child: Option<&JsonOrder>| -> Result<(), S::Error> {
            if let Some(index) = ENTRY_FIELDS.iter().position(|field| *field == key) {
                emitted |= 1 << index;
            }
            if !self.field(&mut map, key, child)?
                && let Some(extra) = extras.get(key)
            {
                map.serialize_entry(key, &JsValue(extra))?;
            }
            Ok(())
        };
        if fields.iter().any(|(key, _)| numeric_key(key).is_some()) {
            let mut numeric: Vec<_> = fields
                .iter()
                .filter_map(|(key, child)| numeric_key(key).map(|n| (n, key, child)))
                .collect();
            numeric.sort_unstable_by_key(|(n, _, _)| *n);
            for (_, key, child) in numeric {
                emit(key, child.as_deref())?;
            }
            for (key, child) in fields {
                if numeric_key(key).is_none() {
                    emit(key, child.as_deref())?;
                }
            }
        } else {
            for (key, child) in fields {
                emit(key, child.as_deref())?;
            }
        }
        for (index, key) in ENTRY_FIELDS.iter().enumerate() {
            if emitted & (1 << index) == 0 {
                self.field(&mut map, key, None)?;
            }
        }
        map.end()
    }
}
struct Entries<'a>(&'a StoredGenerationCatalog);
impl Serialize for Entries<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut seq = serializer.serialize_seq(Some(self.0.snapshot.entries.len()))?;
        for entry in &self.0.snapshot.entries {
            seq.serialize_element(&OrderedEntry {
                entry,
                order: self.0.entry_orders.get(&entry.id).map(AsRef::as_ref),
            })?;
        }
        seq.end()
    }
}
struct Snapshot<'a>(&'a StoredGenerationCatalog);
impl Serialize for Snapshot<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let snapshot = &self.0.snapshot;
        let mut value = serializer.serialize_struct("HistoryCatalogSnapshot", 4)?;
        value.serialize_field("schemaVersion", &snapshot.schema_version)?;
        value.serialize_field("revision", &snapshot.revision)?;
        value.serialize_field("mediaRevision", &snapshot.media_revision)?;
        value.serialize_field("entries", &Entries(self.0))?;
        value.end()
    }
}
struct UndoItem<'a>(&'a StoredUndoItem);
impl Serialize for UndoItem<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let item = self.0;
        let mut value = serializer.serialize_struct("StoredUndoItem", 4)?;
        value.serialize_field(
            "entry",
            &OrderedEntry {
                entry: &item.entry,
                order: Some(&item.entry_order),
            },
        )?;
        value.serialize_field("payloadRevision", &item.payload_revision)?;
        if let Some(revision) = &item.thumbnail_revision {
            value.serialize_field("thumbnailRevision", revision)?;
        }
        if let Some(revision) = item.thumbnail_media_revision {
            value.serialize_field("thumbnailMediaRevision", &revision)?;
        }
        value.end()
    }
}
struct UndoItems<'a>(&'a [StoredUndoItem]);
impl Serialize for UndoItems<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut seq = serializer.serialize_seq(Some(self.0.len()))?;
        for item in self.0 {
            seq.serialize_element(&UndoItem(item))?;
        }
        seq.end()
    }
}
struct Tombstone<'a>(&'a StoredUndoTombstone);
impl Serialize for Tombstone<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let tombstone = self.0;
        let mut value = serializer.serialize_struct("StoredUndoTombstone", 4)?;
        value.serialize_field("token", &tombstone.token)?;
        value.serialize_field("expiresAt", &tombstone.expires_at)?;
        value.serialize_field("items", &UndoItems(&tombstone.items))?;
        if let Some(replacement) = &tombstone.replacement {
            value.serialize_field("replacement", replacement)?;
        }
        value.end()
    }
}
struct Tombstones<'a>(&'a IndexMap<String, StoredUndoTombstone>);
impl Serialize for Tombstones<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(self.0.len()))?;
        map_entries(self.0, |key, value| {
            map.serialize_entry(key, &Tombstone(value))
        })?;
        map.end()
    }
}
pub(crate) struct CatalogBody<'a>(pub &'a StoredGenerationCatalog);
impl Serialize for CatalogBody<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let catalog = self.0;
        let mut value = serializer.serialize_struct("StoredGenerationCatalog", 12)?;
        value.serialize_field("generation", &catalog.generation)?;
        value.serialize_field("previousGeneration", &catalog.previous_generation)?;
        value.serialize_field("snapshot", &Snapshot(catalog))?;
        value.serialize_field("payloadRevisions", &JsMap(&catalog.payload_revisions))?;
        value.serialize_field("thumbnailRevisions", &JsMap(&catalog.thumbnail_revisions))?;
        value.serialize_field(
            "thumbnailMediaRevisions",
            &JsMap(&catalog.thumbnail_media_revisions),
        )?;
        value.serialize_field(
            "linkPreviewRevisions",
            &JsMap(&catalog.link_preview_revisions),
        )?;
        value.serialize_field("undoTombstones", &Tombstones(&catalog.undo_tombstones))?;
        value.serialize_field("appliedOperationIds", &catalog.applied_operation_ids)?;
        value.serialize_field("operationLog", &catalog.operation_log)?;
        value.serialize_field("fieldClocks", &JsMap(&catalog.field_clocks))?;
        value.serialize_field("fieldValues", &ValueMap(&catalog.field_values))?;
        value.end()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        atomic::{read_json, write_atomic_with},
        layout::FileLayout,
    };
    use desktop_crypto::{ProfileCrypto, SensitiveRecord};
    use std::{fs, path::Path};

    async fn assert_record<T: Serialize + Sync>(
        root: &Path,
        crypto: &ProfileCrypto,
        kind: RecordType,
        id: &str,
        revision: &str,
        streamed: &T,
        previous: Value,
    ) {
        let expected = crypto
            .encode_record(SensitiveRecord {
                record_type: kind,
                record_id: id.into(),
                object_revision: revision.into(),
                body: previous,
            })
            .await
            .unwrap();
        let path = root.join(kind.as_str());
        let digest = write_atomic_with(&path, |file| {
            write_plain(file, &crypto.profile_id(), kind, id, revision, streamed)
        })
        .unwrap();
        assert_eq!(
            fs::read(path).unwrap(),
            expected,
            "{kind:?} changed stored bytes"
        );
        assert!(digest.matches(&expected));
    }

    #[tokio::test]
    async fn streamed_fixture_profile_files_equal_the_previous_value_encoding() {
        for relative in ["plain-profile/profile", "plain-profile/field-order/profile"] {
            let fixture = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../fixtures")
                .join(relative);
            let layout = FileLayout::new(fixture);
            let generation = fs::read_to_string(&layout.current).unwrap();
            let generation = generation.trim();
            let paths = layout.generation(generation);
            let envelope = read_json(&paths.catalog).unwrap();
            let crypto = ProfileCrypto::create_plain(
                envelope["authentication"]["profileId"].as_str().unwrap(),
            )
            .unwrap();
            let (catalog, _, _) = parse_catalog(envelope["body"].clone(), generation).unwrap();
            let settings =
                parse_settings(read_json(&paths.shared_settings).unwrap()["body"].clone()).unwrap();
            let slots = parse_slots(
                read_json(&paths.quick_slots).unwrap()["body"].clone(),
                &catalog.snapshot,
            )
            .unwrap();
            let search: StoredSearchIndex = serde_json::from_value(
                read_json(&layout.derived_index(SEARCH_ENGINE_VERSION, generation)).unwrap()["body"].clone()
            ).unwrap();
            let temp = tempfile::tempdir().unwrap();
            assert_record(
                temp.path(),
                &crypto,
                RecordType::Catalog,
                "catalog",
                generation,
                &CatalogBody(&catalog),
                catalog.ordered_value().unwrap(),
            )
            .await;
            assert_record(
                temp.path(),
                &crypto,
                RecordType::SharedSettings,
                "shared-settings",
                generation,
                &settings,
                serde_json::to_value(&settings).unwrap(),
            )
            .await;
            assert_record(
                temp.path(),
                &crypto,
                RecordType::QuickSlots,
                "quick-slots",
                generation,
                &slots,
                serde_json::to_value(&slots).unwrap(),
            )
            .await;
            assert_record(
                temp.path(),
                &crypto,
                RecordType::SearchIndex,
                SEARCH_ENGINE_VERSION,
                generation,
                &search,
                serde_json::to_value(&search).unwrap(),
            )
            .await;
            assert_eq!(
                documents_digest(&search.documents),
                hash(&crate::atomic::pretty_json(
                    &serde_json::to_value(&search.documents).unwrap()
                )),
                "the streamed pretty documents digest must retain whitespace and final newline"
            );
        }
    }

    #[test]
    fn streamed_strings_numbers_and_numeric_keys_match_the_shared_js_writer() {
        let value = clipboard_manager_host::json::parse(
            br#"{"10":"ten","2":"two","4294967295":"not an index","0":"zero","text":"\ud800 \udfff \ufdd0 \ud83d\ude00\n\u0001","numbers":[-0,1e-7,1e21,9007199254740993]}"#
        ).unwrap();
        let mut compact = Vec::new();
        write_json(
            &mut compact,
            &JsValue(&value),
            serde_json::ser::CompactFormatter,
        )
        .unwrap();
        let mut expected = clipboard_manager_host::json::bytes(&value);
        expected.push(b'\n');
        assert_eq!(compact, expected);
        let mut pretty = Vec::new();
        write_json(
            &mut pretty,
            &JsValue(&value),
            PrettyFormatter::with_indent(b"  "),
        )
        .unwrap();
        assert_eq!(pretty, crate::atomic::pretty_json(&value));
    }
}
