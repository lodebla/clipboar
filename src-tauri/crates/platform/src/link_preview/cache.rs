use desktop_contracts::link_preview::LinkPreview;
use std::{collections::HashMap, sync::Arc};

struct Entry {
    preview: Option<Arc<LinkPreview>>,
    expires_at: f64,
    recency: u64,
}

#[derive(Default)]
pub(super) struct PreviewCache {
    entries: HashMap<String, Entry>,
    recency: u64,
}

impl PreviewCache {
    pub fn read(&mut self, key: &str, now: f64) -> Option<Option<Arc<LinkPreview>>> {
        if self.entries.get(key)?.expires_at <= now {
            self.entries.remove(key);
            return None;
        }
        self.recency += 1;
        let entry = self.entries.get_mut(key)?;
        entry.recency = self.recency;
        Some(entry.preview.clone())
    }

    pub fn write(&mut self, key: String, preview: Option<Arc<LinkPreview>>, expires_at: f64) {
        self.recency += 1;
        self.entries.insert(
            key,
            Entry {
                preview,
                expires_at,
                recency: self.recency,
            },
        );
        while self.entries.len() > super::limits::CACHE_ENTRIES {
            let oldest = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.recency)
                .map(|(key, _)| key.clone());
            if let Some(oldest) = oldest {
                self.entries.remove(&oldest);
            } else {
                break;
            }
        }
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }
}
