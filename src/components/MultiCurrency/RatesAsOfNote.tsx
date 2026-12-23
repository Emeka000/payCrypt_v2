import React from "react";
import { useCurrency } from "../../contexts/CurrencyContext";

/**
 * Shows when the exchange rates behind a converted total were fetched.
 * Renders nothing while USD is selected, since no conversion is involved.
 */
const RatesAsOfNote: React.FC<{ className?: string }> = ({
  className = "text-xs text-gray-500",
}) => {
  const { selectedCurrency, ratesStatus, ratesAsOf } = useCurrency();

  if (selectedCurrency === "USD") return null;

  if (ratesStatus === "loading") {
    return <p className={className}>Loading live rates…</p>;
  }

  if (ratesStatus === "unavailable") {
    return (
      <p className={className}>
        Live rates unavailable — totals shown in USD
      </p>
    );
  }

  const asOf = ratesAsOf
    ? new Date(ratesAsOf).toLocaleString()
    : "time unavailable";

  return <p className={className}>Rates as of {asOf}</p>;
};

export default RatesAsOfNote;
