import { afterEach, describe, expect, it, jest } from "@jest/globals";

const mockCreateBatchPayment = jest.fn();

jest.unstable_mockModule("../services/BatchPaymentService.js", () => ({
  default: {
    createBatchPayment: mockCreateBatchPayment,
  },
}));

const { createBatchPayment } = await import("../controllers/batchPaymentController.js");

const mockResponse = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((statusCode) => {
    res.statusCode = statusCode;
    return res;
  });
  res.json = jest.fn((body) => {
    res.body = body;
    return res;
  });
  return res;
};

describe("batch payment controller response", () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it("returns per-item details and counts for a partial batch", async () => {
    const result = {
      success: false,
      httpStatus: 207,
      message: "Batch payment processed with partial failures",
      data: { id: 21, status: "partial_failed" },
      status: "partial",
      results: [
        { index: 0, status: "completed", transactionId: 31 },
        { index: 1, status: "failed", error: "Network unavailable" },
      ],
      succeededCount: 1,
      failedCount: 1,
    };
    mockCreateBatchPayment.mockResolvedValue(result);
    const req = {
      user: { id: 7 },
      body: {
        senderTag: "alice",
        payments: [
          { recipientTag: "bob", amount: "1" },
          { recipientTag: "carol", amount: "2" },
        ],
        atomic: false,
      },
    };
    const res = mockResponse();

    await createBatchPayment(req, res);

    expect(res.statusCode).toBe(207);
    expect(res.body).toEqual({
      success: false,
      message: result.message,
      data: result.data,
      status: "partial",
      results: result.results,
      succeededCount: 1,
      failedCount: 1,
    });
  });
});
