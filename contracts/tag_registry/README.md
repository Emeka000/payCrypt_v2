# Tag Registry Contract

Canonical Soroban registry for tag registration, resolution, ownership transfer,
release, and wallet association.

## Tag transfer event

Every successful `transfer` emits `tag_xfer`.

- **Topics:** `("tag_xfer", sequence)`. `sequence` is a per-contract event counter.
  It is not a schema version.
- **Data:** a `TagTransferred` map.

| Field | Type | Meaning |
| ----- | ---- | ------- |
| `schema_version` | `u32` | Payload version, currently `1` |
| `from` | `Address` | Owner before the transfer |
| `to` | `Address` | Owner after the transfer |
| `tag` | `Bytes` | Canonical tag |

### Version history

| Version | Data | Notes |
| ------- | ---- | ----- |
| unversioned | tuple `(from, to, tag)` | Contracts deployed before `schema_version` existed |
| `1` | map with the fields above | Current |

### Migrating from unversioned events

The topics did not change, but the data went from a positional tuple to a map. A
consumer that reads fields by position must be updated **before** the contract is
upgraded:

1. Deploy a consumer that accepts both shapes. If the data is a tuple, treat it as
   unversioned. If it is a map, read `schema_version` first.
2. Upgrade the contract.
3. Keep the tuple path for as long as you replay ledgers from before the upgrade.
   Past events are never rewritten.

Stop on an unknown `schema_version` instead of guessing. The indexer in
`src/indexer.rs` does this: it returns `UnsupportedSchemaVersion` and leaves its
cursor where it was, so the event is processed after the indexer is upgraded.

### Changing the schema

Any added, removed, renamed, or redefined field needs a new
`TAG_TRANSFERRED_SCHEMA_VERSION`, a row in the table above, and indexer support
released before the contract.
