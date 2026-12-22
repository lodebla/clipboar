//! The existing Electron profile layout; caller-controlled segments use the host codec.
pub use clipboard_manager_host::mailbox::safe_segment;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug)]
pub struct GenerationLayout {
    pub root: PathBuf,
    pub catalog: PathBuf,
    pub shared_settings: PathBuf,
    pub quick_slots: PathBuf,
    pub commit: PathBuf,
}
#[derive(Clone, Debug)]
pub struct FileLayout {
    pub root: PathBuf,
    pub manifest: PathBuf,
    pub current: PathBuf,
    pub generations: PathBuf,
    pub objects: PathBuf,
    pub clip_objects: PathBuf,
    pub thumbnail_objects: PathBuf,
    pub link_preview_objects: PathBuf,
    pub derived_search: PathBuf,
    pub transactions: PathBuf,
    pub mailbox: PathBuf,
    pub mailbox_incoming: PathBuf,
    pub mailbox_outgoing: PathBuf,
    pub mailbox_ack: PathBuf,
    pub mailbox_dead_letter: PathBuf,
    pub recovery: PathBuf,
}
impl FileLayout {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        let root = root.into();
        let objects = root.join("objects");
        let mailbox = root.join("mailbox");
        Self {
            manifest: root.join("manifest.json"),
            current: root.join("CURRENT"),
            generations: root.join("generations"),
            clip_objects: objects.join("clips"),
            thumbnail_objects: objects.join("thumbnails"),
            link_preview_objects: objects.join("link-previews"),
            objects,
            derived_search: root.join("derived/search"),
            transactions: root.join("transactions"),
            mailbox_incoming: mailbox.join("incoming"),
            mailbox_outgoing: mailbox.join("outgoing"),
            mailbox_ack: mailbox.join("ack"),
            mailbox_dead_letter: mailbox.join("dead-letter"),
            mailbox,
            recovery: root.join("recovery"),
            root,
        }
    }
    pub fn generation(&self, id: &str) -> GenerationLayout {
        let root = self.generations.join(safe_segment(id));
        GenerationLayout {
            catalog: root.join("catalog.envelope"),
            shared_settings: root.join("shared-settings.envelope"),
            quick_slots: root.join("quick-slots.envelope"),
            commit: root.join("COMMITTED"),
            root,
        }
    }
    fn object(directory: &Path, id: &str, revision: &str) -> PathBuf {
        directory
            .join(safe_segment(id))
            .join(format!("{}.envelope", safe_segment(revision)))
    }
    pub fn clip_object(&self, id: &str, revision: &str) -> PathBuf {
        Self::object(&self.clip_objects, id, revision)
    }
    pub fn thumbnail_object(&self, id: &str, revision: &str) -> PathBuf {
        Self::object(&self.thumbnail_objects, id, revision)
    }
    pub fn link_preview_object(&self, id: &str, revision: &str) -> PathBuf {
        Self::object(&self.link_preview_objects, id, revision)
    }
    pub fn derived_index(&self, engine: &str, generation: &str) -> PathBuf {
        self.derived_search
            .join(safe_segment(engine))
            .join(format!("{}.envelope", safe_segment(generation)))
    }
    pub fn journal(&self, id: &str) -> PathBuf {
        self.transactions
            .join(format!("{}.journal", safe_segment(id)))
    }
    pub fn outgoing_operation(&self, id: &str) -> PathBuf {
        self.mailbox_outgoing
            .join(format!("{}.json", safe_segment(id)))
    }
    pub fn mailbox_record(&self, namespace: crate::mailbox::MailboxNamespace, id: &str) -> PathBuf {
        let directory = match namespace {
            crate::mailbox::MailboxNamespace::Incoming => &self.mailbox_incoming,
            crate::mailbox::MailboxNamespace::Outgoing => &self.mailbox_outgoing,
            crate::mailbox::MailboxNamespace::Ack => &self.mailbox_ack,
            crate::mailbox::MailboxNamespace::DeadLetter => &self.mailbox_dead_letter,
        };
        directory.join(format!("{}.envelope", safe_segment(id)))
    }
    pub fn recovery_record(&self, id: &str) -> PathBuf {
        self.recovery.join(format!("{}.json", safe_segment(id)))
    }
    pub(crate) fn ensure(&self) -> desktop_contracts::DesktopResult<()> {
        for path in [
            &self.root,
            &self.generations,
            &self.clip_objects,
            &self.thumbnail_objects,
            &self.link_preview_objects,
            &self.derived_search,
            &self.transactions,
            &self.mailbox_incoming,
            &self.mailbox_outgoing,
            &self.mailbox_ack,
            &self.mailbox_dead_letter,
            &self.recovery,
        ] {
            crate::atomic::ensure_durable_directory(path)?;
        }
        Ok(())
    }
}
pub(crate) fn is_generation_id(value: &str) -> bool {
    value.strip_prefix("generation-").is_some_and(|n| {
        n.as_bytes()
            .first()
            .is_some_and(|c| matches!(c, b'1'..=b'9'))
            && n.bytes().all(|c| c.is_ascii_digit())
    })
}
pub(crate) fn is_canonical_generation(value: &str) -> bool {
    is_generation_id(value) && safe_segment(value) == value
}

/// Increment decimal generation strings without narrowing JS's arbitrary BigInt sequence.
pub(crate) fn next_generation<'a>(names: impl Iterator<Item = &'a str>) -> String {
    let maximum = names
        .filter(|name| is_canonical_generation(name))
        .map(|name| &name[11..])
        .max_by(|a, b| a.len().cmp(&b.len()).then(a.cmp(b)))
        .unwrap_or("0");
    let mut digits = maximum.as_bytes().to_vec();
    let mut carry = true;
    for digit in digits.iter_mut().rev() {
        if *digit == b'9' {
            *digit = b'0';
        } else {
            *digit += 1;
            carry = false;
            break;
        }
    }
    if carry {
        digits.insert(0, b'1');
    }
    format!(
        "generation-{}",
        String::from_utf8(digits).expect("decimal digits")
    )
}
