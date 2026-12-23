import { afterEach, describe, expect, it, jest } from "@jest/globals";

jest.unstable_mockModule("../config/database.js", () => ({
  default: jest.fn(),
}));

jest.unstable_mockModule("../services/WebhookService.js", () => ({
  WEBHOOK_EVENTS: {
    SWAP_COMPLETED: "swap.completed",
    SWAP_FAILED: "swap.failed",
  },
  default: {
    dispatch: jest.fn(),
  },
}));

const { SwapService } = await import("../services/SwapService.js");

const tokenModel = {
  findById: jest.fn(),
  findBySymbol: jest.fn(),
};

const chainModel = {
  findById: jest.fn(),
};

const webhookService = {
  dispatch: jest.fn(),
};

const dbClient = jest.fn(() => {
  throw new Error("db table access not expected in this unit test");
});

describe("SwapService quotes", () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it("creates a two-step quote using token prices", async () => {
    chainModel.findById.mockResolvedValue({ id: 1, symbol: "STRK", name: "Starknet" });
    tokenModel.findBySymbol.mockImplementation(async (symbol) => {
      const tokens = {
        STRK: { id: 1, symbol: "STRK", name: "Starknet", decimals: 18, price: 0.2, address: "0x1" },
        BASE: { id: 3, symbol: "BASE", name: "Base", decimals: 18, price: 1, address: "0x2" },
      };
      return tokens[symbol];
    });

    const service = new SwapService({ dbClient, tokenModel, chainModel, webhookService, quoteTtlMs: 60_000 });

    const quote = await service.createQuote({
      userId: 9,
      fromToken: "STRK",
      toToken: "BASE",
      amount: "10",
      chainId: 1,
      slippageBps: 100,
    });

    expect(quote.quoteId).toEqual(expect.any(String));
    expect(quote.requiresConfirmation).toBe(true);
    expect(quote.fromToken).toBe("STRK");
    expect(quote.toToken).toBe("BASE");
    expect(quote.amountIn).toBe("10");
    expect(quote.amountOut).toBe("2");
    expect(quote.minAmountOut).toBe("1.98");
    expect(quote.provider).toBe("internal-price-oracle");
  });

  it("uses the default slippage when the client does not provide one", async () => {
    chainModel.findById.mockResolvedValue({ id: 1, symbol: "STRK", name: "Starknet" });
    tokenModel.findBySymbol.mockImplementation(async (symbol) => ({
      id: symbol === "STRK" ? 1 : 2,
      symbol,
      decimals: 18,
      price: symbol === "STRK" ? 0.2 : 1,
    }));

    const service = new SwapService({ dbClient, tokenModel, chainModel, webhookService });
    const quote = await service.createQuote({
      userId: 9,
      fromToken: "STRK",
      toToken: "BASE",
      amount: "10",
      chainId: 1,
    });

    expect(quote.maxSlippageBps).toBe(50);
    expect(quote.minAmountOut).toBe("1.99");
  });

  it("accepts execution output within the quoted slippage tolerance", async () => {
    chainModel.findById.mockResolvedValue({ id: 1, symbol: "STRK", name: "Starknet" });
    tokenModel.findBySymbol.mockImplementation(async (symbol) => ({
      id: symbol === "STRK" ? 1 : 2,
      symbol,
      decimals: 18,
      price: symbol === "STRK" ? 0.2 : 1,
    }));

    const service = new SwapService({ dbClient, tokenModel, chainModel, webhookService });
    const quote = await service.createQuote({
      userId: 9,
      fromToken: "STRK",
      toToken: "BASE",
      amount: "10",
      chainId: 1,
      maxSlippageBps: 50,
    });

    service.executeWithProvider = jest.fn().mockResolvedValue({
      provider: "mock-provider",
      txHash: "tx-1",
      amountOut: "1.99",
    });
    service.applyLedgerSwap = jest.fn().mockResolvedValue({
      transaction: { id: 1 },
      txHash: "tx-1",
      provider: "mock-provider",
    });

    const result = await service.confirmSwap({ userId: 9, quoteId: quote.quoteId });

    expect(result.status).toBe("completed");
    expect(result.amountOut).toBe("1.99");
    expect(service.applyLedgerSwap).toHaveBeenCalledWith(
      expect.objectContaining({
        execution: expect.objectContaining({ amountOut: "1.99" }),
      }),
    );
  });

  it("rejects execution output below the quoted slippage minimum", async () => {
    chainModel.findById.mockResolvedValue({ id: 1, symbol: "STRK", name: "Starknet" });
    tokenModel.findBySymbol.mockImplementation(async (symbol) => ({
      id: symbol === "STRK" ? 1 : 2,
      symbol,
      decimals: 18,
      price: symbol === "STRK" ? 0.2 : 1,
    }));

    const service = new SwapService({ dbClient, tokenModel, chainModel, webhookService });
    const quote = await service.createQuote({
      userId: 9,
      fromToken: "STRK",
      toToken: "BASE",
      amount: "10",
      chainId: 1,
      maxSlippageBps: 50,
    });

    service.executeWithProvider = jest.fn().mockResolvedValue({
      provider: "mock-provider",
      txHash: "tx-2",
      amountOut: "1.98",
    });
    service.applyLedgerSwap = jest.fn();

    await expect(
      service.confirmSwap({ userId: 9, quoteId: quote.quoteId }),
    ).rejects.toMatchObject({
      code: "SLIPPAGE_EXCEEDED",
      status: 409,
      details: {
        maxSlippageBps: 50,
        minAmountOut: "1.99",
        actualAmountOut: "1.98",
      },
    });
    expect(service.applyLedgerSwap).not.toHaveBeenCalled();
  });

  it("sends the minimum output constraint to the swap provider", async () => {
    const previousAggregatorUrl = process.env.SWAP_AGGREGATOR_URL;
    process.env.SWAP_AGGREGATOR_URL = "https://swap-provider.test";
    const httpClient = {
      post: jest.fn().mockResolvedValue({
        data: { data: { amountOut: "1.99", txHash: "tx-3" } },
      }),
    };
    const service = new SwapService({
      dbClient,
      tokenModel,
      chainModel,
      webhookService,
      httpClient,
    });

    try {
      await service.executeWithAggregator({
        quoteId: "quote-1",
        rawQuote: {},
        chain: { input: "1", key: "stellar" },
        fromToken: { id: 1, symbol: "STRK", address: "G1", decimals: 7 },
        toToken: { id: 2, symbol: "BASE", address: "G2", decimals: 7 },
        amountIn: "10",
        slippageBps: 50,
        minAmountOut: "1.99",
      });

      expect(httpClient.post.mock.calls[0][1]).toMatchObject({
        maxSlippageBps: 50,
        minAmountOut: "1.99",
      });
    } finally {
      if (previousAggregatorUrl === undefined) {
        delete process.env.SWAP_AGGREGATOR_URL;
      } else {
        process.env.SWAP_AGGREGATOR_URL = previousAggregatorUrl;
      }
    }
  });

  it("fails when the quote token pair uses the same token", async () => {
    chainModel.findById.mockResolvedValue({ id: 1, symbol: "STRK", name: "Starknet" });
    tokenModel.findBySymbol.mockResolvedValue({ id: 1, symbol: "STRK", decimals: 18, price: 0.2 });

    const service = new SwapService({ dbClient, tokenModel, chainModel, webhookService });

    await expect(
      service.createQuote({
        userId: 9,
        fromToken: "STRK",
        toToken: "STRK",
        amount: "10",
        chainId: 1,
      }),
    ).rejects.toMatchObject({ code: "SAME_TOKEN", status: 400 });
  });

  it("fails when a quote is confirmed after it expires", async () => {
    chainModel.findById.mockResolvedValue({ id: 1, symbol: "STRK", name: "Starknet" });
    tokenModel.findBySymbol.mockImplementation(async (symbol) => ({
      id: symbol === "STRK" ? 1 : 2,
      symbol,
      decimals: 18,
      price: symbol === "STRK" ? 0.2 : 1,
    }));

    const service = new SwapService({ dbClient, tokenModel, chainModel, webhookService, quoteTtlMs: 1 });
    const quote = await service.createQuote({
      userId: 9,
      fromToken: "STRK",
      toToken: "BASE",
      amount: "10",
      chainId: 1,
    });

    await new Promise((resolve) => setTimeout(resolve, 5));

    await expect(service.confirmSwap({ userId: 9, quoteId: quote.quoteId })).rejects.toMatchObject({
      code: "QUOTE_NOT_FOUND",
      status: 404,
    });
  });
});
