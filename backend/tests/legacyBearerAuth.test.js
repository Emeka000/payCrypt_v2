/** Legacy bearer tokens must be rejected unless the cutoff is valid (issue #1080). */
import { jest, describe, it, expect, beforeEach, afterAll } from "@jest/globals";

const user = { id: 1, username: "alice", email: "alice@example.test" };
const query = {
  where: jest.fn(() => query),
  whereNull: jest.fn(() => query),
  first: jest.fn(),
};

jest.unstable_mockModule("../config/database.js", () => ({ default: jest.fn(() => query) }));
jest.unstable_mockModule("../config/jwt.js", () => ({
  signToken: jest.fn(),
  verifyToken: jest.fn(() => ({ userId: 1 })),
}));
jest.unstable_mockModule("../config/rateLimiting.js", () => ({
  createUserRateLimiter: jest.fn(),
  createTierRateLimiter: jest.fn(),
}));

const { authenticate } = await import("../middleware/auth.js");
const { ACCESS_COOKIE } = await import("../utils/authCookies.js");

const originalEnv = { ...process.env };
const FUTURE = "2999-12-31T23:59:59Z";

const run = async (req) => {
  const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
  const next = jest.fn();
  await authenticate({ headers: {}, cookies: {}, ...req }, res, next);
  return { res, next };
};
const bearer = { headers: { authorization: "Bearer token" } };

const expectRejected = ({ res, next }) => {
  expect(res.status).toHaveBeenCalledWith(401);
  expect(res.json).toHaveBeenCalledWith({ error: "Bearer authentication is disabled" });
  expect(next).not.toHaveBeenCalled();
};

describe("legacy bearer authentication", () => {
  beforeEach(() => {
    query.first.mockResolvedValue(user);
    process.env.LEGACY_BEARER_AUTH_ENABLED = "true";
    process.env.LEGACY_BEARER_AUTH_UNTIL = FUTURE;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it("accepts bearer tokens before a valid cutoff", async () => {
    const { res, next } = await run(bearer);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  it("rejects bearer tokens when the cutoff is unset", async () => {
    delete process.env.LEGACY_BEARER_AUTH_UNTIL;
    expectRejected(await run(bearer));
  });

  it.each([
    ["empty", ""],
    ["not a date", "never"],
    ["text that Date.parse reads as the year 2099", "disabled 2099"],
    ["a bare year", "2999"],
    ["missing a timezone", "2999-12-31T23:59:59"],
    ["an impossible date", "2999-13-01T00:00:00Z"],
    ["in the past", "2020-01-01T00:00:00Z"],
  ])("rejects bearer tokens when the cutoff is %s", async (_label, value) => {
    process.env.LEGACY_BEARER_AUTH_UNTIL = value;
    expectRejected(await run(bearer));
  });

  it.each([undefined, "false", "1"])("rejects bearer tokens when enabled is %s", async (value) => {
    if (value === undefined) delete process.env.LEGACY_BEARER_AUTH_ENABLED;
    else process.env.LEGACY_BEARER_AUTH_ENABLED = value;
    expectRejected(await run(bearer));
  });

  it("does not affect cookie authentication", async () => {
    delete process.env.LEGACY_BEARER_AUTH_UNTIL;
    const { next } = await run({ cookies: { [ACCESS_COOKIE]: "token" } });
    expect(next).toHaveBeenCalledTimes(1);
  });
});
