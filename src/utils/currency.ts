/**
 * Display-currency helpers for the dashboard.
 *
 * Rates are USD-based, as returned by `GET /exchange-rates`
 * (e.g. `{ USD: 1, NGN: 1600, GBP: 0.79 }` means 1 USD = 1600 NGN).
 * All balances are stored and reported in USD, so conversion is always
 * `usd * rate[target]`.
 */

export const DISPLAY_CURRENCIES = ["USD", "NGN", "GBP"] as const;
export type DisplayCurrency = (typeof DISPLAY_CURRENCIES)[number];

export const DEFAULT_DISPLAY_CURRENCY: DisplayCurrency = "USD";
export const CURRENCY_STORAGE_KEY = "paycrypt.displayCurrency";

export type ExchangeRates = Record<string, number>;

export const isDisplayCurrency = (value: unknown): value is DisplayCurrency =>
  typeof value === "string" &&
  (DISPLAY_CURRENCIES as readonly string[]).includes(value);

export const loadDisplayCurrency = (): DisplayCurrency => {
  try {
    const stored = window.localStorage.getItem(CURRENCY_STORAGE_KEY);
    return isDisplayCurrency(stored) ? stored : DEFAULT_DISPLAY_CURRENCY;
  } catch {
    // Storage can be blocked (private mode, disabled cookies).
    return DEFAULT_DISPLAY_CURRENCY;
  }
};

export const saveDisplayCurrency = (currency: DisplayCurrency): void => {
  try {
    window.localStorage.setItem(CURRENCY_STORAGE_KEY, currency);
  } catch {
    // Non-fatal: the choice simply won't persist across reloads.
  }
};

/**
 * Keeps only finite, positive USD-based rates. Anything malformed is dropped
 * so one bad entry can't corrupt a conversion.
 */
export const parseExchangeRates = (value: unknown): ExchangeRates | null => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const rates: ExchangeRates = {};
  for (const [code, raw] of Object.entries(value as Record<string, unknown>)) {
    const rate = typeof raw === "string" ? Number(raw) : raw;
    if (typeof rate === "number" && Number.isFinite(rate) && rate > 0) {
      rates[code] = rate;
    }
  }
  return Object.keys(rates).length > 0 ? rates : null;
};

/**
 * Returns the currency that can actually be used for display. A non-USD
 * selection falls back to USD when no usable rate is available.
 */
export const resolveActiveCurrency = (
  selected: DisplayCurrency,
  rates: ExchangeRates | null
): DisplayCurrency => {
  if (selected === "USD") return "USD";
  return rates && rates[selected] !== undefined ? selected : "USD";
};

/**
 * Converts a USD amount into `currency`. Returns `null` when the rate is
 * missing so callers never render NaN.
 */
export const convertFromUsd = (
  amountUsd: number,
  currency: DisplayCurrency,
  rates: ExchangeRates | null
): number | null => {
  if (!Number.isFinite(amountUsd)) return null;
  if (currency === "USD") return amountUsd;
  const rate = rates?.[currency];
  if (rate === undefined) return null;
  return amountUsd * rate;
};
