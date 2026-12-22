/**
 * Escrow migration and claim SQL, run against PostgreSQL in an isolated schema.
 * Skipped when no database is reachable (CI provides one).
 */
import { jest, describe, it, expect, beforeAll, afterAll, beforeEach } from "@jest/globals";
import knexFactory from "knex";
import { up, down } from "../migrations/20261222000000_create_escrows_table.js";

const schema = `escrow_${process.pid}_${Date.now()}`;
const db = knexFactory({
  client: "pg",
  connection: {
    host: process.env.DB_HOST,
    port: process.env.DB_PORT,
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD || "",
  },
  searchPath: [schema],
  pool: { min: 0, max: 6 },
  acquireConnectionTimeout: 3000,
});
const dbAvailable = await db.raw("select 1").then(() => true).catch(() => false);
if (!dbAvailable) await db.destroy();

jest.unstable_mockModule("../config/database.js", () => ({ default: db }));
const { default: Escrow, REFUND_CLAIM_TTL_MS } = await import("../models/Escrow.js");

const describeDb = dbAvailable ? describe : describe.skip;
const NOW = new Date("2027-01-01T00:00:00.000Z");
const at = (ms) => new Date(NOW.getTime() + ms);
const insert = (patch = {}) => Escrow.create({
  depositor_id: 1, beneficiary_id: 2, arbiter_id: 3, recipient_tag: "bob",
  amount: "1.5", token: "USDC", status: "funded", expires_at: at(-1000), ...patch,
});
const claimIds = async (options) => (await Escrow.claimExpired({ now: NOW, ...options })).map((e) => e.id);

describeDb("Escrow model", () => {
  beforeAll(async () => {
    await db.raw("create schema ??", [schema]);
    await db.schema.createTable("users", (t) => t.increments("id"));
    await db("users").insert([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]);
    await up(db);
  });
  beforeEach(() => db("escrows").del());
  afterAll(async () => {
    await down(db);
    await db.raw("drop schema ?? cascade", [schema]);
    await db.destroy();
  });

  it("claims an escrow exactly at its expiry, and not a millisecond before", async () => {
    const due = await insert({ expires_at: NOW });
    await insert({ expires_at: at(1) });
    expect(await claimIds()).toEqual([due.id]);
    expect((await Escrow.findById(due.id)).status).toBe("refunding");
  });

  it("only claims funded escrows", async () => {
    for (const status of ["pending", "disputed", "resolved", "released", "refunded"]) await insert({ status });
    expect(await claimIds()).toEqual([]);
  });

  it("never gives the same escrow to concurrent sweeps", async () => {
    for (let i = 0; i < 6; i++) await insert();
    const claims = (await Promise.all([1, 2, 3].map(() => claimIds({ limit: 2 })))).flat();
    expect(new Set(claims).size).toBe(claims.length);
  });

  it("recovers a claim only once it is stale", async () => {
    await insert({ status: "refunding", refund_attempted_at: at(-REFUND_CLAIM_TTL_MS + 1) });
    const stale = await insert({ status: "refunding", refund_attempted_at: at(-REFUND_CLAIM_TTL_MS) });
    expect(await claimIds()).toEqual([stale.id]);
  });

  it("prefers escrows that have not been attempted", async () => {
    await insert({ expires_at: at(-9000), refund_attempted_at: at(-5000) });
    const fresh = await insert();
    expect(await claimIds({ limit: 1 })).toEqual([fresh.id]);
  });

  it("applies a transition only from an allowed status", async () => {
    const { id } = await insert();
    expect(await Escrow.transition(id, ["disputed"], { status: "resolved" })).toBeUndefined();
    expect(await Escrow.transition(id, ["funded"], { status: "disputed" })).toMatchObject({ status: "disputed" });
  });

  it("lists escrows for every participant, filtered by status", async () => {
    await insert();
    for (const userId of [1, 2, 3]) expect(await Escrow.findByUser(userId)).toHaveLength(1);
    expect(await Escrow.findByUser(4)).toHaveLength(0);
    expect(await Escrow.findByUser(1, "disputed")).toHaveLength(0);
  });
});
