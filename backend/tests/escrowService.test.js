/** Escrow disputes and the expiry sweep (issues #1081 and #1082). */
import { jest, describe, it, expect, beforeEach } from "@jest/globals";

const chain = { getState: jest.fn(), refundExpired: jest.fn(), isConfigured: jest.fn() };
const model = {
  create: jest.fn(), findById: jest.fn(), findByUser: jest.fn(), transition: jest.fn(), claimExpired: jest.fn(),
};
const publish = jest.fn();
const recipientQuery = { where: jest.fn(() => recipientQuery), first: jest.fn() };

jest.unstable_mockModule("../config/database.js", () => ({ default: jest.fn(() => recipientQuery) }));
jest.unstable_mockModule("../config/redis.js", () => ({ publish }));
jest.unstable_mockModule("../models/Escrow.js", () => ({ default: model }));
jest.unstable_mockModule("../services/SorobanEscrowClient.js", () => ({ default: chain }));

const { default: EscrowService } = await import("../services/EscrowService.js");
jest.spyOn(console, "error").mockImplementation(() => {});

const DEPOSITOR = 1;
const BENEFICIARY = 2;
const ARBITER = 3;
const STRANGER = 4;

let row;
const setRow = (patch = {}) => {
  row = {
    id: 9, depositor_id: DEPOSITOR, beneficiary_id: BENEFICIARY, arbiter_id: ARBITER,
    amount: "100", token: "USDC", contract_address: "CESCROW", status: "funded",
    disputed_by: null, disputed_at: null, resolution: null, ...patch,
  };
};
const onChain = (state, resolution = null) => chain.getState.mockResolvedValue({ state, resolution });

beforeEach(() => {
  jest.clearAllMocks();
  setRow();
  model.findById.mockImplementation(async () => row);
  model.create.mockImplementation(async (data) => ({ id: 9, ...data }));
  model.transition.mockImplementation(async (id, from, patch) => {
    if (!from.includes(row.status)) return undefined;
    row = { ...row, ...patch };
    return row;
  });
  recipientQuery.first.mockResolvedValue({ id: BENEFICIARY });
});

describe("createEscrow", () => {
  const create = (options) => EscrowService.createEscrow(DEPOSITOR, "bob", 100, "USDC", 7, "alice", options);

  it("records parties, arbiter and expiry", async () => {
    const before = Date.now();
    const { escrow } = await create({ arbiterId: ARBITER });
    expect(escrow).toMatchObject({
      depositor_id: DEPOSITOR, beneficiary_id: BENEFICIARY, arbiter_id: ARBITER, status: "pending",
    });
    expect(escrow.expires_at.getTime()).toBeGreaterThanOrEqual(before + 7 * 86_400_000);
  });

  it.each([DEPOSITOR, BENEFICIARY])("rejects party %s as arbiter", async (arbiterId) => {
    await expect(create({ arbiterId })).rejects.toMatchObject({ code: "ESCROW_INVALID_ARBITER" });
  });

  it("rejects an unknown recipient", async () => {
    recipientQuery.first.mockResolvedValue(undefined);
    await expect(create()).rejects.toMatchObject({ code: "ESCROW_RECIPIENT_NOT_FOUND" });
  });
});

describe("markFunded", () => {
  beforeEach(() => setRow({ status: "pending", contract_address: null }));

  it("links the contract once it is funded on-chain", async () => {
    onChain("Created");
    await expect(EscrowService.markFunded(9, DEPOSITOR, "CNEW")).resolves.toMatchObject({
      status: "funded", contract_address: "CNEW",
    });
  });

  it("is limited to the depositor", async () => {
    await expect(EscrowService.markFunded(9, BENEFICIARY, "CNEW")).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe("raiseDispute", () => {
  it.each([DEPOSITOR, BENEFICIARY])("lets party %s record an on-chain dispute", async (userId) => {
    onChain("Disputed");
    const escrow = await EscrowService.raiseDispute(9, userId, " not delivered ");
    expect(escrow).toMatchObject({ status: "disputed", disputed_by: userId, dispute_reason: "not delivered" });
    expect(publish).toHaveBeenCalledWith("escrow:updates", expect.objectContaining({ event: "EscrowDisputed", escrowId: 9 }));
  });

  it.each([ARBITER, STRANGER])("rejects unauthorized caller %s", async (userId) => {
    await expect(EscrowService.raiseDispute(9, userId, "x")).rejects.toMatchObject({ statusCode: 403 });
    expect(model.transition).not.toHaveBeenCalled();
  });

  it("does not record a dispute the contract does not have", async () => {
    onChain("Created");
    await expect(EscrowService.raiseDispute(9, DEPOSITOR, "x")).rejects.toMatchObject({
      code: "ESCROW_CHAIN_STATE_MISMATCH",
    });
    expect(row.status).toBe("funded");
    expect(publish).not.toHaveBeenCalled();
  });

  it("adds details to a dispute the sweep mirrored first, but only once", async () => {
    onChain("Disputed");
    setRow({ status: "disputed" });
    await EscrowService.raiseDispute(9, BENEFICIARY, "late");
    expect(row.disputed_by).toBe(BENEFICIARY);
    await expect(EscrowService.raiseDispute(9, DEPOSITOR, "again")).rejects.toMatchObject({ code: "ESCROW_INVALID_STATE" });
  });

  it.each(["pending", "refunded", "resolved"])("rejects a %s escrow", async (status) => {
    setRow({ status });
    await expect(EscrowService.raiseDispute(9, DEPOSITOR, "x")).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe("resolveDispute", () => {
  beforeEach(() => setRow({ status: "disputed", disputed_by: DEPOSITOR }));

  it.each([
    ["arbiter", { id: ARBITER, role: "user" }, "released"],
    ["arbiter", { id: ARBITER, role: "user" }, "refunded"],
    ["admin", { id: STRANGER, role: "admin" }, "refunded"],
  ])("lets an %s record %#", async (_label, user, resolution) => {
    onChain("Resolved", resolution);
    const escrow = await EscrowService.resolveDispute(9, user, resolution, "checked");
    expect(escrow).toMatchObject({ status: "resolved", resolution, resolved_by: user.id });
    expect(publish).toHaveBeenCalledWith("escrow:updates", expect.objectContaining({ event: "EscrowResolved", resolution }));
  });

  it.each([
    ["the depositor", { id: DEPOSITOR, role: "user" }],
    ["the beneficiary", { id: BENEFICIARY, role: "user" }],
    ["a stranger", { id: STRANGER, role: "user" }],
    ["an admin who is a party", { id: DEPOSITOR, role: "super_admin" }],
  ])("rejects %s", async (_label, user) => {
    await expect(EscrowService.resolveDispute(9, user, "released")).rejects.toMatchObject({ statusCode: 403 });
    expect(row.status).toBe("disputed");
  });

  it("rejects an outcome that differs from the contract's", async () => {
    onChain("Resolved", "refunded");
    await expect(EscrowService.resolveDispute(9, { id: ARBITER }, "released")).rejects.toMatchObject({
      code: "ESCROW_RESOLUTION_MISMATCH",
    });
  });

  it("rejects an unknown outcome and an escrow without a dispute", async () => {
    await expect(EscrowService.resolveDispute(9, { id: ARBITER }, "split")).rejects.toMatchObject({ statusCode: 400 });
    setRow({ status: "funded" });
    await expect(EscrowService.resolveDispute(9, { id: ARBITER }, "released")).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe("sweepExpiredEscrows", () => {
  beforeEach(() => {
    setRow({ status: "refunding" });
    model.claimExpired.mockImplementation(async () => [row]);
  });

  it("refunds on-chain and emits EscrowRefunded with reason expired", async () => {
    onChain("Created");
    chain.refundExpired.mockResolvedValue("txhash");
    await expect(EscrowService.sweepExpiredEscrows()).resolves.toEqual({ total: 1, refunded: 1, synced: 0, failed: 0 });
    expect(chain.refundExpired).toHaveBeenCalledWith("CESCROW");
    expect(row).toMatchObject({ status: "refunded", refund_tx_hash: "txhash" });
    expect(publish).toHaveBeenCalledWith("escrow:updates", expect.objectContaining({ event: "EscrowRefunded", reason: "expired" }));
  });

  it("does not submit again when the escrow was already refunded on-chain", async () => {
    onChain("Expired");
    await EscrowService.sweepExpiredEscrows();
    expect(chain.refundExpired).not.toHaveBeenCalled();
    expect(row.status).toBe("refunded");
  });

  it.each([
    ["Released", null, "released"],
    ["Cancelled", null, "cancelled"],
    ["Disputed", null, "disputed"],
    ["Resolved", "released", "resolved"],
  ])("mirrors %s instead of refunding", async (state, resolution, status) => {
    onChain(state, resolution);
    await expect(EscrowService.sweepExpiredEscrows()).resolves.toMatchObject({ synced: 1, refunded: 0 });
    expect(chain.refundExpired).not.toHaveBeenCalled();
    expect(row).toMatchObject({ status, resolution });
  });

  it("puts a failed refund back for the next sweep and carries on", async () => {
    const failing = { ...row, id: 8 };
    model.claimExpired.mockResolvedValue([failing, row]);
    onChain("Created");
    chain.refundExpired.mockRejectedValueOnce(new Error("NotExpired")).mockResolvedValueOnce("txhash");
    model.transition.mockImplementation(async (id, from, patch) => ({ ...failing, id, ...patch }));

    await expect(EscrowService.sweepExpiredEscrows()).resolves.toMatchObject({ refunded: 1, failed: 1 });
    expect(model.transition).toHaveBeenCalledWith(8, ["refunding"], { status: "funded" });
    expect(publish).toHaveBeenCalledTimes(1);
  });
});

describe("reading escrows", () => {
  it("hides an escrow from users who take no part in it", async () => {
    await expect(EscrowService.getEscrowDetails(9, STRANGER)).rejects.toMatchObject({ statusCode: 404 });
    await expect(EscrowService.getEscrowDetails(9, ARBITER)).resolves.toMatchObject({ escrow: { id: 9 } });
  });
});
