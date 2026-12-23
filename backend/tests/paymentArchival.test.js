import { jest } from "@jest/globals";

const archiveBatch = jest.fn();
jest.unstable_mockModule("../models/TransactionArchive.js", () => ({
  default: { archiveBatch },
}));
jest.unstable_mockModule("../config/redis.js", () => ({ redisConnection: null }));

const { archiveOldPayments } = await import("../workers/paymentArchival.js");
const { validateEnv } = await import("../config/env.validation.js");

const NOW = new Date("2026-12-22T00:00:00.000Z");

describe("payment archival job (issue #1089)", () => {
  beforeEach(() => {
    archiveBatch.mockReset();
    delete process.env.PAYMENT_ARCHIVE_AFTER_DAYS;
    delete process.env.PAYMENT_ARCHIVE_BATCH_SIZE;
  });

  it("archives in batches until none are left, 90 days back by default", async () => {
    archiveBatch.mockResolvedValueOnce(500).mockResolvedValueOnce(20).mockResolvedValueOnce(0);

    const result = await archiveOldPayments(NOW);

    expect(result).toEqual({ archived: 520, cutoff: "2026-09-23T00:00:00.000Z" });
    expect(archiveBatch).toHaveBeenCalledTimes(3);
    expect(archiveBatch).toHaveBeenCalledWith(new Date("2026-09-23T00:00:00.000Z"), 500);
  });

  it("uses the configured threshold and batch size", async () => {
    process.env.PAYMENT_ARCHIVE_AFTER_DAYS = "30";
    process.env.PAYMENT_ARCHIVE_BATCH_SIZE = "10";
    archiveBatch.mockResolvedValue(0);

    await archiveOldPayments(NOW);

    expect(archiveBatch).toHaveBeenCalledWith(new Date("2026-11-22T00:00:00.000Z"), 10);
  });

  it.each(["0", "-5", "1.5", "ninety"])("refuses the threshold %p", async (value) => {
    process.env.PAYMENT_ARCHIVE_AFTER_DAYS = value;

    await expect(archiveOldPayments(NOW)).rejects.toThrow("PAYMENT_ARCHIVE_AFTER_DAYS");
    expect(archiveBatch).not.toHaveBeenCalled();
    expect(() => validateEnv(process.env)).toThrow("PAYMENT_ARCHIVE_AFTER_DAYS");
  });

  it("propagates database errors so the queue can retry", async () => {
    archiveBatch.mockRejectedValue(new Error("connection lost"));
    await expect(archiveOldPayments(NOW)).rejects.toThrow("connection lost");
  });
});
