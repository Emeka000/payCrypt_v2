import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  ReactNode,
} from "react";
import { apiClient } from "../utils/api";
import { formatCurrency } from "../utils/amount";
import {
  DisplayCurrency,
  ExchangeRates,
  convertFromUsd,
  loadDisplayCurrency,
  parseExchangeRates,
  resolveActiveCurrency,
  saveDisplayCurrency,
} from "../utils/currency";

type RatesStatus = "loading" | "ready" | "unavailable";

interface CurrencyContextType {
  /** Currency the user selected (persisted). */
  selectedCurrency: DisplayCurrency;
  /** Currency actually used for display; USD when rates are unavailable. */
  activeCurrency: DisplayCurrency;
  setSelectedCurrency: (currency: DisplayCurrency) => void;
  /** Formats a USD amount in the active display currency. */
  formatUsd: (amountUsd: number) => string;
  ratesStatus: RatesStatus;
  /** ISO timestamp of the cached rate set, or null if the server doesn't know. */
  ratesAsOf: string | null;
}

const CurrencyContext = createContext<CurrencyContextType | undefined>(
  undefined
);

export const useCurrency = (): CurrencyContextType => {
  const context = useContext(CurrencyContext);
  if (!context) {
    throw new Error("useCurrency must be used within a CurrencyProvider");
  }
  return context;
};

interface CurrencyProviderProps {
  children: ReactNode;
}

export const CurrencyProvider: React.FC<CurrencyProviderProps> = ({
  children,
}) => {
  const [selectedCurrency, setSelectedState] = useState<DisplayCurrency>(
    loadDisplayCurrency
  );
  const [rates, setRates] = useState<ExchangeRates | null>(null);
  const [ratesStatus, setRatesStatus] = useState<RatesStatus>("loading");
  const [ratesAsOf, setRatesAsOf] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    const loadRates = async () => {
      try {
        // Sequential on purpose: fetching rates may refresh the server cache,
        // so the freshness lookup must run after it to report the new timestamp.
        const ratesRes = await apiClient.get<{ data?: unknown }>(
          "/exchange-rates"
        );
        const parsed = parseExchangeRates(ratesRes?.data);
        if (!parsed) throw new Error("Malformed exchange rate response");

        let asOf: string | null = null;
        try {
          const freshnessRes = await apiClient.get<{
            data?: { fetchedAt?: string | null };
          }>("/exchange-rates/freshness");
          asOf = freshnessRes?.data?.fetchedAt ?? null;
        } catch (error) {
          // Rates are still usable without a timestamp; the note will say so.
          console.error("Failed to load rate freshness:", error);
        }

        if (cancelled) return;
        setRates(parsed);
        setRatesAsOf(asOf);
        setRatesStatus("ready");
      } catch (error) {
        console.error("Failed to load exchange rates:", error);
        if (cancelled) return;
        setRates(null);
        setRatesAsOf(null);
        setRatesStatus("unavailable");
      }
    };

    loadRates();
    return () => {
      cancelled = true;
    };
  }, []);

  const setSelectedCurrency = useCallback((currency: DisplayCurrency) => {
    setSelectedState(currency);
    saveDisplayCurrency(currency);
  }, []);

  const activeCurrency = useMemo(
    () => resolveActiveCurrency(selectedCurrency, rates),
    [selectedCurrency, rates]
  );

  const formatUsd = useCallback(
    (amountUsd: number) => {
      const converted = convertFromUsd(amountUsd, activeCurrency, rates);
      if (converted === null) return formatCurrency(amountUsd, "USD");
      return formatCurrency(converted, activeCurrency);
    },
    [activeCurrency, rates]
  );

  const value = useMemo<CurrencyContextType>(
    () => ({
      selectedCurrency,
      activeCurrency,
      setSelectedCurrency,
      formatUsd,
      ratesStatus,
      ratesAsOf,
    }),
    [
      selectedCurrency,
      activeCurrency,
      setSelectedCurrency,
      formatUsd,
      ratesStatus,
      ratesAsOf,
    ]
  );

  return (
    <CurrencyContext.Provider value={value}>{children}</CurrencyContext.Provider>
  );
};
