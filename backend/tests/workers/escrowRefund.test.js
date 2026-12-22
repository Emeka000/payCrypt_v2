import { jest, describe, it, expect, beforeEach } from "@jest/globals";

let processor;
const add = jest.fn().mockResolvedValue({});
const sweep = jest.fn().mockResolvedValue({ total: 0 });
const isConfigured = jest.fn();

jest.unstable_mockModule("bullmq", () => ({
  Worker: jest.fn(function (_name, fn) {
    processor = fn;
    this.on = jest.fn();
  }),
  Queue: jest.fn(function () {
    this.add = add;
  }),
}));
jest.unstable_mockModule("../../config/redis.js", () => ({ redisConnection: {} }));
jest.unstable_mockModule("../../utils/bullmqAlerts.js", () => ({ default: jest.fn() }));
jest.unstable_mockModule("../../services/EscrowService.js", () => ({ default: { sweepExpiredEscrows: sweep } }));
jest.unstable_mockModule("../../services/SorobanEscrowClient.js", () => ({ default: { isConfigured } }));
jest.spyOn(console, "warn").mockImplementation(() => {});

const { registerEscrowRefundJob } = await import("../../workers/escrowRefund.js");

describe("escrow refund worker", () => {
  beforeEach(() => add.mockClear());

  it("sweeps expired escrows on each run", async () => {
    await expect(processor({})).resolves.toEqual({ total: 0 });
    expect(sweep).toHaveBeenCalledTimes(1);
  });

  it("schedules a repeating sweep when Soroban is configured", async () => {
    isConfigured.mockReturnValue(true);
    await registerEscrowRefundJob();
    expect(add).toHaveBeenCalledWith("sweep-expired-escrows", {}, { repeat: { every: 60_000 } });
  });

  it("does not schedule the sweep without Soroban settings", async () => {
    isConfigured.mockReturnValue(false);
    await registerEscrowRefundJob();
    expect(add).not.toHaveBeenCalled();
  });
});
