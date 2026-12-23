/**
 * Payment archival against a real PostgreSQL (issue #1089).
 *
 * Runs only when DATABASE_URL is set. Everything happens in a private schema
 * that is dropped afterwards, so existing data is never touched.
 */
import { jest } from "@jest/globals";
import knexFactory from "knex";

const SCHEMA = `payment_archival_test_${process.pid}`;
const describeWithDb = process.env.DATABASE_URL ? describe : describe.skip;

const MIGRATIONS = [
  "004_create_transactions_table",
  "20260220115816_add_metadata_to_transactions",
  "20260220150000_add_idempotency_to_transactions",
  "20260220205900_add_notes_to_transactions",
  "20260220211500_add_soft_delete_to_transactions",
  "20260221200700_add_search_vector_to_transactions",
  "20260326000000_add_fingerprint_unique_to_transactions",
];

const OLD = "2026-01-15T12:00:00.000Z";
const RECENT = "2026-12-01T12:00:00.000Z";
const NOW = new Date("2026-12-22T00:00:00.000Z");

describeWithDb("payment archival on PostgreSQL", () => {
  let knex;
  let archiveMigration;
  let Transaction;
  let TransactionArchive;
  let archiveOldPayments;

  beforeAll(async () => {
    knex = knexFactory({
      client: "pg",
      connection: process.env.DATABASE_URL,
      searchPath: [SCHEMA],
      pool: { min: 1, max: 4 },
    });
    await knex.raw(`CREATE SCHEMA ${SCHEMA}`);
    await knex.schema.createTable("users", (t) => {
      t.increments("id");
      t.string("email");
      t.string("tag");
    });
    await knex.schema.createTable("tokens", (t) => {
      t.increments("id");
      ["name", "symbol", "logo_url"].forEach((c) => t.string(c));
    });
    await knex.schema.createTable("chains", (t) => {
      t.increments("id");
      ["name", "symbol", "block_explorer"].forEach((c) => t.string(c));
    });
    for (const name of MIGRATIONS) {
      await (await import(`../migrations/${name}.js`)).up(knex);
    }
    archiveMigration = await import("../migrations/20261222000000_create_transaction_archives.js");
    await archiveMigration.up(knex);
    await knex("users").insert({ email: "a@example.test", tag: "alice" });

    jest.unstable_mockModule("../config/database.js", () => ({ default: knex }));
    jest.unstable_mockModule("../config/redis.js", () => ({
      default: {
        get: async () => null,
        set: async () => "OK",
        del: async () => 1,
        scan: async () => ({ cursor: 0, keys: [] }),
      },
      redisConnection: null,
      recordCacheHit: () => {},
      recordCacheMiss: () => {},
    }));
    jest.unstable_mockModule("../services/WebhookService.js", () => ({ default: {} }));

    ({ default: Transaction } = await import("../models/Transaction.js"));
    ({ default: TransactionArchive } = await import("../models/TransactionArchive.js"));
    ({ archiveOldPayments } = await import("../workers/paymentArchival.js"));
  });

  afterAll(async () => {
    if (!knex) return;
    await knex.raw(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await knex.destroy();
  });

  beforeEach(() => knex("transactions").del());

  const insert = async (overrides = {}) => {
    const [row] = await knex("transactions")
      .insert({
        user_id: 1,
        type: "payment",
        status: "completed",
        amount: "12.3456789012",
        usd_value: 12,
        description: "january rent",
        notes: "flat 3",
        extra: JSON.stringify({ fee: "0.1" }),
        metadata: { invoice: "INV-7" },
        created_at: OLD,
        ...overrides,
      })
      .returning("*");
    return row;
  };
  const hot = (id) => knex("transactions").where({ id }).first();

  it("keeps a summary in the main table and the full row in cold storage", async () => {
    const { id } = await insert();

    await expect(archiveOldPayments(NOW)).resolves.toMatchObject({ archived: 1 });

    const summary = await hot(id);
    expect(summary).toMatchObject({
      status: "completed",
      amount: "12.3456789012",
      description: "january rent",
      notes: "flat 3",
      extra: null,
      metadata: null,
    });
    expect(summary.archived_at).toBeInstanceOf(Date);

    const { payload } = await knex("transaction_archives").where({ transaction_id: id }).first();
    expect(payload).toMatchObject({
      id,
      extra: '{"fee":"0.1"}',
      metadata: { invoice: "INV-7" },
      notes: "flat 3",
    });
    expect(payload).not.toHaveProperty("search_vector");
  });

  it("leaves recent and unfinished payments alone", async () => {
    const recent = await insert({ created_at: RECENT });
    const pending = await insert({ status: "pending" });

    await expect(archiveOldPayments(NOW)).resolves.toMatchObject({ archived: 0 });

    for (const { id } of [recent, pending]) {
      expect(await hot(id)).toMatchObject({ archived_at: null, metadata: { invoice: "INV-7" } });
    }
  });

  it("still returns archived payments from every history query", async () => {
    const old = await insert();
    const recent = await insert({ created_at: RECENT, metadata: null });
    await archiveOldPayments(NOW);
    const ids = (rows) => rows.map((row) => row.id);

    expect(ids(await Transaction.getByUser(1))).toEqual([recent.id, old.id]);
    expect(ids(await Transaction.getByTag(1))).toEqual([recent.id, old.id]);
    expect(Number(await Transaction.countByTag(1))).toBe(2);
    expect(ids(await Transaction.getAll(10, 0, "INV-7"))).toEqual([old.id]);
    expect(ids(await Transaction.getByUser(1, 10, 0, { noteSearch: "flat" }))).toHaveLength(2);
    expect((await Transaction.searchByUser(1, "january")).total).toBe(2);
  });

  it("returns the full record when an archived payment is read directly", async () => {
    const { id } = await insert({ idempotency_key: "key-1" });
    await archiveOldPayments(NOW);
    const full = { extra: '{"fee":"0.1"}', metadata: { invoice: "INV-7" } };

    expect(await Transaction.findById(id)).toMatchObject(full);
    expect(await Transaction.findByIdWithDeleted(id)).toMatchObject(full);
    expect(await Transaction.findByIdempotencyKey("key-1")).toMatchObject(full);

    await Transaction.update(id, { notes: "edited" });
    expect(await Transaction.findById(id)).toMatchObject({ ...full, notes: "edited" });
  });

  it("does not archive a row twice, even with concurrent runs", async () => {
    for (let i = 0; i < 6; i += 1) await insert();

    const cutoff = new Date("2026-09-01T00:00:00.000Z");
    const counts = await Promise.all([
      TransactionArchive.archiveBatch(cutoff, 4),
      TransactionArchive.archiveBatch(cutoff, 4),
    ]);
    const rest = await archiveOldPayments(NOW);

    expect(counts[0] + counts[1] + rest.archived).toBe(6);
    expect(await knex("transaction_archives")).toHaveLength(6);
    await expect(archiveOldPayments(NOW)).resolves.toMatchObject({ archived: 0 });
  });

  it("restores archived payments when the migration is rolled back", async () => {
    const kept = await insert();
    const changed = await insert();
    const empty = await insert({ metadata: null, extra: null });
    await archiveOldPayments(NOW);
    await knex("transactions").where({ id: changed.id }).update({ metadata: { v: 2 } });

    await archiveMigration.down(knex);
    try {
      expect(await hot(kept.id)).toMatchObject({
        extra: '{"fee":"0.1"}',
        metadata: { invoice: "INV-7" },
      });
      expect((await hot(changed.id)).metadata).toEqual({ v: 2 });
      expect(await hot(empty.id)).toMatchObject({ metadata: null, extra: null });
      expect(await hot(kept.id)).not.toHaveProperty("archived_at");
    } finally {
      await archiveMigration.up(knex);
    }
  });
});
