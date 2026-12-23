//! Soroban tag event listener / indexer.
//!
//! Consumes tag registration, transfer, resolution, and recovery events emitted
//! by Soroban contracts, plus router rotations emitted by the wallet contract, and
//! normalizes them into persisted records. Ingestion is
//! idempotent (events are deduplicated by their identity) and restart-safe (the
//! indexer resumes from the last processed ledger/cursor).
//!
//! Transfer and rotation payloads are versioned by the emitting contract. Parsing
//! is gated on that version: an event with a version this build does not know is
//! rejected with [`IndexerError::UnsupportedSchemaVersion`] and the cursor stays
//! put, so it is picked up again once the indexer is upgraded.

use std::collections::{BTreeMap, HashSet};
use std::fmt;

/// Schema version attached to every normalized record.
pub const EVENT_SCHEMA_VERSION: u32 = 1;

/// Highest `TagTransferred` payload version this build can parse.
pub const TAG_TRANSFERRED_MAX_VERSION: u32 = 1;

/// Highest `RouterRotated` payload version this build can parse.
pub const ROUTER_ROTATED_MAX_VERSION: u32 = 1;

/// The kinds of events this listener understands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TagEventKind {
    Registration,
    Transfer,
    Resolution,
    Recovery,
    /// The wallet contract replaced its active router.
    RouterRotation,
}

impl TagEventKind {
    /// Maps a raw Soroban topic (first topic symbol) to a known event kind.
    pub fn from_topic(topic: &str) -> Option<Self> {
        match topic {
            "register" | "registration" => Some(TagEventKind::Registration),
            "transfer" | "tag_xfer" => Some(TagEventKind::Transfer),
            "resolve" | "resolution" => Some(TagEventKind::Resolution),
            "recover" | "recovery" => Some(TagEventKind::Recovery),
            "router_rotated" => Some(TagEventKind::RouterRotation),
            _ => None,
        }
    }
}

/// A raw event as delivered by the Soroban RPC / ledger stream.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawEvent {
    pub ledger: u32,
    pub tx_hash: String,
    pub contract_id: String,
    pub topics: Vec<String>,
    pub data: String,
    /// Entries of the event's data map, keyed by field name. Empty when the
    /// data is not a map, as in `tag_xfer` events that predate versioning.
    pub data_fields: BTreeMap<String, String>,
}

impl RawEvent {
    fn field(&self, name: &str) -> Result<&str, IndexerError> {
        self.data_fields
            .get(name)
            .map(String::as_str)
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| IndexerError::MalformedEvent(format!("missing field: {name}")))
    }

    fn number<T: std::str::FromStr>(&self, name: &str) -> Result<T, IndexerError> {
        let value = self.field(name)?;
        value.parse().map_err(|_| {
            IndexerError::MalformedEvent(format!("field {name} is not a valid number: {value}"))
        })
    }
}

/// Decoded payload of a wallet `router_rotated` event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouterRotation {
    pub old_address: String,
    pub new_address: String,
    /// Ledger close time of the rotation, in Unix seconds.
    pub rotated_at: u64,
}

/// A normalized, persistable tag event record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TagEventRecord {
    pub ledger: u32,
    pub tx_hash: String,
    pub contract_id: String,
    pub topics: Vec<String>,
    pub schema_version: u32,
    pub kind: TagEventKind,
    pub payload: String,
    /// Payload version declared by the contract. `None` for events that carry
    /// no version, including transfers emitted before versioning.
    pub event_schema_version: Option<u32>,
    /// Set only for [`TagEventKind::RouterRotation`].
    pub router_rotation: Option<RouterRotation>,
}

impl TagEventRecord {
    /// Stable identity used for idempotent deduplication.
    pub fn identity(&self) -> String {
        format!("{}:{}:{}", self.ledger, self.tx_hash, self.contract_id)
    }
}

/// Errors surfaced while ingesting events.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IndexerError {
    /// The event is missing required fields or has an unknown topic.
    MalformedEvent(String),
    /// A ledger gap was detected between the cursor and the incoming event.
    LedgerGap { expected: u32, found: u32 },
    /// The payload version is not one this build knows how to parse.
    UnsupportedSchemaVersion { topic: String, found: u32 },
}

impl fmt::Display for IndexerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            IndexerError::MalformedEvent(msg) => write!(f, "malformed event: {msg}"),
            IndexerError::LedgerGap { expected, found } => {
                write!(f, "ledger gap: expected {expected}, found {found}")
            }
            IndexerError::UnsupportedSchemaVersion { topic, found } => {
                write!(f, "unsupported schema version {found} for {topic} event")
            }
        }
    }
}

impl std::error::Error for IndexerError {}

/// Persistence boundary for normalized records and the ingestion cursor.
pub trait EventStore {
    fn put(&mut self, record: &TagEventRecord) -> Result<(), String>;
    fn get(&self, identity: &str) -> Option<TagEventRecord>;
    fn last_processed_ledger(&self) -> Option<u32>;
    fn set_last_processed_ledger(&mut self, ledger: u32) -> Result<(), String>;
}

/// In-memory store, useful for tests and as a reference implementation.
#[derive(Debug, Default)]
pub struct MemoryEventStore {
    records: Vec<TagEventRecord>,
    cursor: Option<u32>,
}

impl MemoryEventStore {
    /// Router history of the wallet `contract_id`, in ingestion order.
    pub fn router_rotations<'a>(
        &'a self,
        contract_id: &'a str,
    ) -> impl Iterator<Item = &'a RouterRotation> + 'a {
        self.records
            .iter()
            .filter(move |record| record.contract_id == contract_id)
            .filter_map(|record| record.router_rotation.as_ref())
    }
}

impl EventStore for MemoryEventStore {
    fn put(&mut self, record: &TagEventRecord) -> Result<(), String> {
        self.records.push(record.clone());
        Ok(())
    }

    fn get(&self, identity: &str) -> Option<TagEventRecord> {
        self.records.iter().find(|r| r.identity() == identity).cloned()
    }

    fn last_processed_ledger(&self) -> Option<u32> {
        self.cursor
    }

    fn set_last_processed_ledger(&mut self, ledger: u32) -> Result<(), String> {
        self.cursor = Some(ledger);
        Ok(())
    }
}

/// The tag event listener: normalizes, deduplicates, and persists events.
pub struct TagEventListener<S: EventStore> {
    store: S,
    seen: HashSet<String>,
    cursor: Option<u32>,
}

impl<S: EventStore> TagEventListener<S> {
    /// Builds a listener, restoring the cursor from the store for restart safety.
    pub fn new(store: S) -> Self {
        let cursor = store.last_processed_ledger();
        Self {
            store,
            seen: HashSet::new(),
            cursor,
        }
    }

    /// The last ledger successfully processed, if any.
    pub fn cursor(&self) -> Option<u32> {
        self.cursor
    }

    /// Normalizes a raw event into a persistable record.
    pub fn normalize(raw: &RawEvent) -> Result<TagEventRecord, IndexerError> {
        if raw.tx_hash.trim().is_empty() {
            return Err(IndexerError::MalformedEvent("missing tx_hash".into()));
        }
        if raw.contract_id.trim().is_empty() {
            return Err(IndexerError::MalformedEvent("missing contract_id".into()));
        }
        let topic = raw
            .topics
            .first()
            .ok_or_else(|| IndexerError::MalformedEvent("missing topics".into()))?;
        let kind = TagEventKind::from_topic(topic)
            .ok_or_else(|| IndexerError::MalformedEvent(format!("unknown topic: {topic}")))?;
        let (event_schema_version, router_rotation) = Self::decode_payload(raw, topic, kind)?;

        Ok(TagEventRecord {
            ledger: raw.ledger,
            tx_hash: raw.tx_hash.clone(),
            contract_id: raw.contract_id.clone(),
            topics: raw.topics.clone(),
            schema_version: EVENT_SCHEMA_VERSION,
            kind,
            payload: raw.data.clone(),
            event_schema_version,
            router_rotation,
        })
    }

    /// Validates a versioned payload, returning its version and any typed data.
    fn decode_payload(
        raw: &RawEvent,
        topic: &str,
        kind: TagEventKind,
    ) -> Result<(Option<u32>, Option<RouterRotation>), IndexerError> {
        let max_version = match kind {
            // Transfers emitted before versioning carry a positional tuple, not
            // a map. They stay valid so history can be replayed.
            TagEventKind::Transfer if raw.data_fields.is_empty() => return Ok((None, None)),
            TagEventKind::Transfer => TAG_TRANSFERRED_MAX_VERSION,
            TagEventKind::RouterRotation => ROUTER_ROTATED_MAX_VERSION,
            _ => return Ok((None, None)),
        };

        // Gate before reading any other field: their names and meaning are only
        // known for supported versions.
        let version = raw.number::<u32>("schema_version")?;
        if version == 0 || version > max_version {
            return Err(IndexerError::UnsupportedSchemaVersion {
                topic: topic.to_string(),
                found: version,
            });
        }

        let rotation = if kind == TagEventKind::RouterRotation {
            Some(RouterRotation {
                old_address: raw.field("old_address")?.to_string(),
                new_address: raw.field("new_address")?.to_string(),
                rotated_at: raw.number("rotated_at")?,
            })
        } else {
            for name in ["from", "to", "tag"] {
                raw.field(name)?;
            }
            None
        };
        Ok((Some(version), rotation))
    }

    /// Ingests a single raw event.
    ///
    /// Idempotent: a duplicate event identity is skipped without error.
    /// Restart-safe: the cursor advances only after a successful persist.
    pub fn ingest(&mut self, raw: &RawEvent) -> Result<Option<TagEventRecord>, IndexerError> {
        let record = Self::normalize(raw)?;
        let identity = record.identity();

        if self.seen.contains(&identity) || self.store.get(&identity).is_some() {
            return Ok(None);
        }

        if let Some(cursor) = self.cursor {
            if record.ledger > cursor + 1 {
                return Err(IndexerError::LedgerGap {
                    expected: cursor + 1,
                    found: record.ledger,
                });
            }
        }

        self.store
            .put(&record)
            .map_err(IndexerError::MalformedEvent)?;
        self.seen.insert(identity);

        if self.cursor.map_or(true, |c| record.ledger > c) {
            self.cursor = Some(record.ledger);
            self.store
                .set_last_processed_ledger(record.ledger)
                .map_err(IndexerError::MalformedEvent)?;
        }

        Ok(Some(record))
    }

    /// Ingests a batch of raw events in order.
    pub fn ingest_batch(
        &mut self,
        raws: &[RawEvent],
    ) -> Result<Vec<TagEventRecord>, IndexerError> {
        let mut persisted = Vec::new();
        for raw in raws {
            if let Some(record) = self.ingest(raw)? {
                persisted.push(record);
            }
        }
        Ok(persisted)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw(ledger: u32, tx: &str, topic: &str) -> RawEvent {
        RawEvent {
            ledger,
            tx_hash: tx.into(),
            contract_id: "CABC".into(),
            topics: vec![topic.into(), "tag".into()],
            data: "payload".into(),
            data_fields: BTreeMap::new(),
        }
    }

    fn with_fields(mut event: RawEvent, fields: &[(&str, &str)]) -> RawEvent {
        event.data_fields = fields
            .iter()
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .collect();
        event
    }

    fn transfer(ledger: u32, version: &str) -> RawEvent {
        with_fields(
            raw(ledger, "tx-transfer", "tag_xfer"),
            &[
                ("schema_version", version),
                ("from", "GOLD"),
                ("to", "GNEW"),
                ("tag", "alice"),
            ],
        )
    }

    fn rotation(ledger: u32, tx: &str, version: &str, old: &str, new: &str) -> RawEvent {
        with_fields(
            raw(ledger, tx, "router_rotated"),
            &[
                ("schema_version", version),
                ("old_address", old),
                ("new_address", new),
                ("rotated_at", "1700000000"),
            ],
        )
    }

    #[test]
    fn normalizes_all_event_kinds() {
        for (topic, kind) in [
            ("register", TagEventKind::Registration),
            ("transfer", TagEventKind::Transfer),
            ("resolve", TagEventKind::Resolution),
            ("recover", TagEventKind::Recovery),
        ] {
            let record = TagEventListener::<MemoryEventStore>::normalize(&raw(1, "tx", topic))
                .expect("valid event");
            assert_eq!(record.kind, kind);
            assert_eq!(record.schema_version, EVENT_SCHEMA_VERSION);
            assert_eq!(record.ledger, 1);
            assert_eq!(record.tx_hash, "tx");
            assert_eq!(record.contract_id, "CABC");
            assert_eq!(record.topics, vec![topic.to_string(), "tag".to_string()]);
        }
    }

    #[test]
    fn duplicate_events_are_ignored() {
        let mut listener = TagEventListener::new(MemoryEventStore::default());
        let event = raw(1, "tx1", "register");

        assert!(listener.ingest(&event).unwrap().is_some());
        assert!(listener.ingest(&event).unwrap().is_none());
        assert_eq!(listener.cursor(), Some(1));
    }

    #[test]
    fn ledger_gap_is_reported() {
        let mut listener = TagEventListener::new(MemoryEventStore::default());
        listener.ingest(&raw(1, "tx1", "register")).unwrap();

        let err = listener.ingest(&raw(3, "tx3", "transfer")).unwrap_err();
        assert_eq!(err, IndexerError::LedgerGap { expected: 2, found: 3 });
    }

    #[test]
    fn malformed_events_are_rejected() {
        let mut listener = TagEventListener::new(MemoryEventStore::default());

        let mut missing_topic = raw(1, "tx1", "register");
        missing_topic.topics.clear();
        assert!(matches!(
            listener.ingest(&missing_topic),
            Err(IndexerError::MalformedEvent(_))
        ));

        let unknown = raw(1, "tx2", "bogus");
        assert!(matches!(
            listener.ingest(&unknown),
            Err(IndexerError::MalformedEvent(_))
        ));

        let mut no_tx = raw(1, "", "register");
        no_tx.tx_hash = "".into();
        assert!(matches!(
            listener.ingest(&no_tx),
            Err(IndexerError::MalformedEvent(_))
        ));
    }

    #[test]
    fn resumes_from_persisted_cursor() {
        let mut store = MemoryEventStore::default();
        store.set_last_processed_ledger(5).unwrap();

        let listener = TagEventListener::new(store);
        assert_eq!(listener.cursor(), Some(5));
    }

    #[test]
    fn versioned_transfer_records_the_contract_schema_version() {
        let mut listener = TagEventListener::new(MemoryEventStore::default());
        let record = listener.ingest(&transfer(1, "1")).unwrap().unwrap();
        assert_eq!(record.kind, TagEventKind::Transfer);
        assert_eq!(record.event_schema_version, Some(1));
    }

    #[test]
    fn unversioned_transfer_is_still_accepted() {
        let mut listener = TagEventListener::new(MemoryEventStore::default());
        let record = listener.ingest(&raw(1, "tx", "tag_xfer")).unwrap().unwrap();
        assert_eq!(record.kind, TagEventKind::Transfer);
        assert_eq!(record.event_schema_version, None);
    }

    #[test]
    fn unknown_schema_versions_are_rejected_without_advancing() {
        let mut listener = TagEventListener::new(MemoryEventStore::default());
        listener.ingest(&raw(1, "tx1", "register")).unwrap();

        for event in [transfer(2, "2"), rotation(2, "tx2", "2", "ROLD", "RNEW")] {
            assert_eq!(
                listener.ingest(&event).unwrap_err(),
                IndexerError::UnsupportedSchemaVersion {
                    topic: event.topics[0].clone(),
                    found: 2,
                }
            );
        }
        assert_eq!(listener.cursor(), Some(1));

        // Nothing was marked as seen, so a supported replay still lands.
        assert!(listener.ingest(&transfer(2, "1")).unwrap().is_some());
        assert_eq!(listener.cursor(), Some(2));
    }

    #[test]
    fn versioned_payloads_with_bad_fields_are_malformed() {
        let mut listener = TagEventListener::new(MemoryEventStore::default());
        let mut no_version = transfer(1, "1");
        no_version.data_fields.remove("schema_version");
        let mut no_recipient = transfer(1, "1");
        no_recipient.data_fields.remove("to");
        let mut bad_time = rotation(1, "tx", "1", "ROLD", "RNEW");
        bad_time.data_fields.insert("rotated_at".into(), "soon".into());

        for event in [
            no_version,
            no_recipient,
            transfer(1, "one"),
            raw(1, "tx", "router_rotated"),
            bad_time,
        ] {
            assert!(matches!(
                listener.ingest(&event),
                Err(IndexerError::MalformedEvent(_))
            ));
        }
        assert_eq!(listener.cursor(), None);
    }

    #[test]
    fn router_rotations_are_stored_as_a_history() {
        let mut listener = TagEventListener::new(MemoryEventStore::default());
        let first = rotation(1, "tx1", "1", "R1", "R2");
        listener.ingest(&first).unwrap();
        listener.ingest(&rotation(2, "tx2", "1", "R2", "R3")).unwrap();
        assert!(listener.ingest(&first).unwrap().is_none(), "replay is a no-op");

        let hop = |old: &str, new: &str| RouterRotation {
            old_address: old.into(),
            new_address: new.into(),
            rotated_at: 1_700_000_000,
        };
        let history: Vec<_> = listener.store.router_rotations("CABC").cloned().collect();
        assert_eq!(history, [hop("R1", "R2"), hop("R2", "R3")]);
        assert_eq!(listener.store.router_rotations("COTHER").count(), 0);
    }
}
