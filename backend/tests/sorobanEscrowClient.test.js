/** Builds real transactions against a stubbed RPC server. */
import { jest, describe, it, expect, beforeEach, afterAll } from "@jest/globals";
import {
  Account, Keypair, Networks, StrKey, rpc, xdr,
} from "@stellar/stellar-sdk";

const { default: client } = await import("../services/SorobanEscrowClient.js");

const originalEnv = { ...process.env };
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 7));
const keeper = Keypair.random();
const variant = (name) => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name)]);
const struct = (key, val) => xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val })]);
const calledMethod = (tx) =>
  tx.operations[0].func.invokeContract().functionName().toString();

const spy = (name) => jest.spyOn(rpc.Server.prototype, name);
const simulate = spy("simulateTransaction");
const getAccount = spy("getAccount");
const prepare = spy("prepareTransaction");
const send = spy("sendTransaction");
const poll = spy("pollTransaction");

beforeEach(() => {
  jest.clearAllMocks();
  process.env.SOROBAN_RPC_URL = "http://localhost:8000/rpc";
  process.env.SOROBAN_NETWORK_PASSPHRASE = Networks.TESTNET;
  process.env.ESCROW_KEEPER_SECRET = keeper.secret();
  getAccount.mockResolvedValue(new Account(keeper.publicKey(), "41"));
  prepare.mockImplementation(async (tx) => tx);
  send.mockResolvedValue({ status: "PENDING", hash: "abc" });
  poll.mockResolvedValue({ status: "SUCCESS" });
});
afterAll(() => {
  process.env = originalEnv;
});

describe("getState", () => {
  it("decodes the contract's state enum", async () => {
    simulate.mockResolvedValue({ result: { retval: struct("state", variant("Created")) }, transactionData: {} });
    await expect(client.getState(CONTRACT)).resolves.toEqual({ state: "Created", resolution: null });
  });

  it("reads the outcome of a resolved dispute", async () => {
    simulate.mockImplementation(async (tx) => ({
      transactionData: {},
      result: {
        retval: calledMethod(tx) === "get"
          ? struct("state", variant("Resolved"))
          : struct("status", variant("Refunded")),
      },
    }));
    await expect(client.getState(CONTRACT)).resolves.toEqual({ state: "Resolved", resolution: "refunded" });
  });

  it("reports a failed simulation", async () => {
    simulate.mockResolvedValue({ error: "Error(Contract, #1)" });
    await expect(client.getState(CONTRACT)).rejects.toThrow("Error(Contract, #1)");
  });
});

describe("refundExpired", () => {
  it("submits a signed refund_expired call and returns its hash", async () => {
    await expect(client.refundExpired(CONTRACT)).resolves.toBe("abc");
    const [tx] = send.mock.calls[0];
    expect(calledMethod(tx)).toBe("refund_expired");
    expect(tx.operations[0].func.invokeContract().args()).toHaveLength(0);
    expect(keeper.verify(tx.hash(), tx.signatures[0].signature())).toBe(true);
  });

  it("does not submit a call that fails preparation", async () => {
    prepare.mockRejectedValue(new Error("NotExpired"));
    await expect(client.refundExpired(CONTRACT)).rejects.toThrow("NotExpired");
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["ERROR", "TRY_AGAIN_LATER"])("rejects a %s submission", async (status) => {
    send.mockResolvedValue({ status, hash: "abc" });
    await expect(client.refundExpired(CONTRACT)).rejects.toThrow(status);
  });

  it.each(["FAILED", "NOT_FOUND"])("rejects a %s transaction", async (status) => {
    poll.mockResolvedValue({ status });
    await expect(client.refundExpired(CONTRACT)).rejects.toThrow(status);
  });
});

it("names the missing settings", async () => {
  delete process.env.ESCROW_KEEPER_SECRET;
  expect(client.isConfigured()).toBe(false);
  await expect(client.refundExpired(CONTRACT)).rejects.toThrow("ESCROW_KEEPER_SECRET");
});
