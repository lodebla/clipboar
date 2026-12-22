//! Order-only metadata bridges typed DTOs and JS's insertion-ordered objects.
//! Scalar content is not duplicated. Extras retain only unknown fields omitted by
//! the typed projection; this metadata never appears in the on-disk schema.
use indexmap::IndexMap;
use serde_json::{Map, Value};
use std::borrow::Cow;
#[derive(Clone, Debug, Default)]
pub(crate) enum JsonOrder {
    #[default]
    Scalar,
    Object {
        fields: Vec<(Cow<'static, str>, Option<Box<JsonOrder>>)>,
        extras: IndexMap<Cow<'static, str>, Value>,
    },
    Array(Vec<JsonOrder>),
}
fn field_key(key: &str) -> Cow<'static, str> {
    const KEYS: &[&str] = &[
        "id",
        "positionId",
        "timestamp",
        "type",
        "content",
        "language",
        "isPinned",
        "source",
        "searchableText",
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
        "domain",
        "pageTitle",
        "faviconUrl",
        "name",
        "executable",
        "windowTitle",
        "path",
        "size",
        "extension",
        "modifiedAt",
        "kind",
        "text",
    ];
    KEYS.iter()
        .find(|known| **known == key)
        .map_or_else(|| Cow::Owned(key.into()), |known| Cow::Borrowed(*known))
}
impl JsonOrder {
    pub fn capture(original: &Value, typed: &Value) -> Self {
        match original {
            Value::Object(object) => {
                let mut fields = Vec::with_capacity(object.len());
                let mut extras = IndexMap::new();
                for (key, value) in object {
                    let key = field_key(key);
                    if let Some(projected) = typed.get(key.as_ref()) {
                        fields.push((key, Self::nested(Self::capture(value, projected))));
                    } else {
                        extras.insert(key.clone(), value.clone());
                        fields.push((key, None));
                    }
                }
                Self::Object { fields, extras }
            }
            Value::Array(array) => Self::Array(
                array
                    .iter()
                    .enumerate()
                    .map(|(index, value)| Self::capture(value, typed.get(index).unwrap_or(value)))
                    .collect(),
            ),
            _ => Self::Scalar,
        }
    }
    pub fn native(value: &Value) -> Self {
        Self::capture(value, value)
    }
    fn nested(order: Self) -> Option<Box<Self>> {
        match order {
            Self::Scalar => None,
            order => Some(Box::new(order)),
        }
    }
    pub fn fixed_object(fields: &[&'static str]) -> Self {
        Self::Object {
            fields: fields
                .iter()
                .map(|name| (Cow::Borrowed(*name), None))
                .collect(),
            extras: IndexMap::new(),
        }
    }
    pub fn apply(&self, value: Value) -> Value {
        match (self, value) {
            (Self::Object { fields, extras }, Value::Object(mut current)) => {
                let mut ordered = Map::with_capacity(current.len() + extras.len());
                for (key, order) in fields {
                    if let Some((key, value)) = current.shift_remove_entry(key.as_ref()) {
                        ordered.insert(
                            key,
                            match order {
                                Some(order) => order.apply(value),
                                None => value,
                            },
                        );
                    } else if let Some(value) = extras.get(key.as_ref()) {
                        ordered.insert(key.to_string(), value.clone());
                    }
                }
                ordered.extend(current);
                Value::Object(ordered)
            }
            (Self::Array(orders), Value::Array(array)) => Value::Array(
                array
                    .into_iter()
                    .enumerate()
                    .map(|(index, value)| match orders.get(index) {
                        Some(order) => order.apply(value),
                        None => value,
                    })
                    .collect(),
            ),
            (_, value) => value,
        }
    }
    pub fn touch(&mut self, key: &str) {
        if let Self::Object { fields, .. } = self
            && !fields.iter().any(|(name, _)| name == key)
        {
            fields.push((field_key(key), None));
        }
    }
    pub fn remove(&mut self, key: &str) {
        if let Self::Object { fields, extras } = self {
            fields.retain(|(name, _)| name != key);
            extras.shift_remove(key);
        }
    }
    pub fn set_child(&mut self, key: &str, child: Self) {
        if let Self::Object { fields, extras } = self {
            extras.shift_remove(key);
            let child = Self::nested(child);
            if let Some((_, order)) = fields.iter_mut().find(|(name, _)| name == key) {
                *order = child;
            } else {
                fields.push((field_key(key), child));
            }
        }
    }
    pub fn child(&self, key: &str) -> Option<&Self> {
        match self {
            Self::Object { fields, .. } => fields
                .iter()
                .find_map(|(name, child)| if name == key { child.as_deref() } else { None }),
            _ => None,
        }
    }
}
pub(crate) fn catalog_entry_order(
    entry: &desktop_contracts::HistoryCatalogEntry,
    raw_item: Option<&Value>,
) -> JsonOrder {
    const FIELDS: &[&str] = &[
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
    let typed = serde_json::to_value(entry).expect("catalog entry");
    let mut order = JsonOrder::Object {
        fields: FIELDS
            .iter()
            .map(|field| {
                (
                    field_key(field),
                    typed
                        .get(*field)
                        .map(JsonOrder::native)
                        .and_then(JsonOrder::nested),
                )
            })
            .collect(),
        extras: IndexMap::new(),
    };
    if let Some(raw) = raw_item {
        for field in ["sourceContext", "files", "sourceApp"] {
            if let (Some(raw), Some(typed)) = (raw.get(field), typed.get(field)) {
                order.set_child(field, JsonOrder::capture(raw, typed));
            }
        }
    }
    order
}
pub(crate) fn materialized_item_order(
    item: &desktop_contracts::ClipboardItem,
    entry_order: Option<&JsonOrder>,
) -> JsonOrder {
    const FIELDS: &[&str] = &[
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
    let typed = serde_json::to_value(item).expect("clipboard item");
    let mut order = JsonOrder::Object {
        fields: FIELDS
            .iter()
            .map(|field| {
                (
                    field_key(field),
                    typed
                        .get(*field)
                        .map(JsonOrder::native)
                        .and_then(JsonOrder::nested),
                )
            })
            .collect(),
        extras: IndexMap::new(),
    };
    if let Some(entry_order) = entry_order {
        for field in ["files", "sourceApp", "sourceContext"] {
            if let Some(child) = entry_order.child(field) {
                order.set_child(field, child.clone());
            }
        }
    }
    order
}
