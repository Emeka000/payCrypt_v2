import React, { useEffect, useMemo, useState } from "react";
import {
  ArrowUpRight,
  ChevronDown,
  Tag,
  Send,
  Banknote,
  Coins,
  Zap,
  Shield,
  Info,
} from "lucide-react";
import { formatCurrency, formatCrypto } from "../../utils/amount";
import { calculateMaxWithdrawable } from "../../utils/withdrawFees";
import { UserTokenBalance } from "../../interfaces";
import { apiClient, ApiError } from "../../utils/api";
import toast from "react-hot-toast";

type WithdrawType = "wallet" | "fiat" | "tag";
interface DepositByTagAndWalletResponse {
  data: "success";
  txHash: string;
}
interface ChainOption {
  id: number;
  name: string;
  symbol: string;
}
interface FeeEstimate {
  chain: string;
  token: string;
  amount: number;
  networkFee: { rate: string; amount: string };
  platformFee: { rate: string; amount: string };
  totalFee: { rate: string; amount: string };
  amountAfterFees: string;
}


const WithdrawView: React.FC = () => {
  const [withdrawType, setWithdrawType] = useState<WithdrawType>("wallet");
  const [selectedBalance, setSelectedBalance] =
    useState<UserTokenBalance | null>(null);
  const [recipientAddress, setRecipientAddress] = useState("");
  const [recipientTag, setRecipientTag] = useState("");
  const [bankAccount, setBankAccount] = useState("");
  const [amount, setAmount] = useState<string>("");
  const [isProcessing, setIsProcessing] = useState(false);
  const [balances, setBalances] = useState<UserTokenBalance[]>([]);
  // Set when the backend requires a 2FA code for a high-value transfer.
  const [twoFactorRequired, setTwoFactorRequired] = useState(false);
  const [twoFactorCode, setTwoFactorCode] = useState("");
  const [chains, setChains] = useState<ChainOption[]>([]);
  const [selectedChain, setSelectedChain] = useState("");
  const [estimate, setEstimate] = useState<FeeEstimate | null>(null);
  const [estimateError, setEstimateError] = useState<string | null>(null);
  const [isEstimating, setIsEstimating] = useState(false);

  useEffect(() => {
    apiClient
      .get<UserTokenBalance[]>("/balances")
      .then(setBalances)
      .catch((err) => console.error("Error fetching balances:", err));
    apiClient
      .get<ChainOption[]>("/chains")
      .then((list) => {
        if (!Array.isArray(list)) return;
        setChains(list);
        setSelectedChain((current) => current || list[0]?.name || "");
      })
      .catch((err) => console.error("Error fetching chains:", err));
  }, []);

  const balance = selectedBalance ? Number(selectedBalance.amount) : 0;
  const inputAmount = Number(amount) || 0;

  const feeParams = useMemo(
    () => ({
      baseFee: 0.05,
      platformFeeRate: 0.001,
      fiatFee: withdrawType === "fiat" ? 5 : 0,
    }),
    [withdrawType]
  );

  // Fees are paid out of the same balance, so the withdrawable max must
  // leave enough headroom to cover its own fees (network fee + platform
  // fee + fiat reserve) rather than allowing the full balance to be entered.
  const maxAmount = useMemo(
    () => calculateMaxWithdrawable(balance, feeParams),
    [balance, feeParams]
  );

  const feeType =
    withdrawType === "wallet" ? "crypto" : withdrawType === "tag" ? "tag" : "bank";

  // Server-side fee estimate. Re-requested (debounced) whenever the asset,
  // chain, amount or destination type changes.
  useEffect(() => {
    if (!selectedBalance || !selectedChain || inputAmount <= 0) {
      setEstimate(null);
      setEstimateError(null);
      setIsEstimating(false);
      return;
    }

    let cancelled = false;
    const timer = setTimeout(() => {
      setIsEstimating(true);
      const params = new URLSearchParams({
        type: feeType,
        chain: selectedChain,
        token: selectedBalance.token_symbol,
        amount: String(inputAmount),
      });
      apiClient
        .get<FeeEstimate>(`/fees/estimate?${params.toString()}`)
        .then((result) => {
          if (cancelled) return;
          setEstimate(result);
          setEstimateError(null);
        })
        .catch((err) => {
          if (cancelled) return;
          setEstimate(null);
          setEstimateError(
            err instanceof Error ? err.message : "Could not load fee estimate"
          );
        })
        .finally(() => {
          if (!cancelled) setIsEstimating(false);
        });
    }, 300);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [selectedBalance, selectedChain, inputAmount, feeType]);

  const reservedForFees = useMemo(
    () => Math.max(0, balance - maxAmount),
    [balance, maxAmount]
  );

  const isValidAmount = inputAmount > 0 && inputAmount <= maxAmount;
  const isTwoFactorReady = !twoFactorRequired || twoFactorCode.trim().length >= 6;
  const isValidRecipient =
    withdrawType === "wallet"
      ? recipientAddress.trim().length > 0
      : withdrawType === "tag"
        ? recipientTag.trim().length > 0
        : bankAccount.trim().length > 0;

  const handleWithdraw = async () => {
    if (withdrawType === "tag" || withdrawType === "wallet") {
      try {
        const url = withdrawType === "tag" ? "/wallets/send-to-tag" : "/wallets/send-to-wallet"
        const transferFields = withdrawType === "tag" ? {
          balance_id: selectedBalance?.id,
          amount: amount,
          receiver_tag: recipientTag,
        } : {
          balance_id: selectedBalance?.id,
          amount: amount,
          receiver_address: recipientAddress,
        }
        const body = twoFactorRequired
          ? { ...transferFields, twoFactorToken: twoFactorCode.trim() }
          : transferFields;
        setIsProcessing(true);
        const response = await apiClient.post<DepositByTagAndWalletResponse>(
          url,
          body
        );
        setIsProcessing(false);
        if (response.data === "success" && response.txHash) {
          const txHash = response.txHash;
          toast.success(`Deposit successful!\nTransaction Hash: ${txHash}`);
          setAmount("");
          setRecipientAddress("");
          setRecipientTag("");
          setBankAccount("");
          setTwoFactorRequired(false);
          setTwoFactorCode("");
        } else {
          toast.error("Deposit failed. Please try again.");
        }
      } catch (error) {
        setIsProcessing(false);
        const errorCode =
          error instanceof ApiError
            ? (error.data as { code?: string } | undefined)?.code
            : undefined;
        if (errorCode === "TWO_FACTOR_REQUIRED" || errorCode === "INVALID_TWO_FACTOR_TOKEN") {
          setTwoFactorRequired(true);
          if (errorCode === "INVALID_TWO_FACTOR_TOKEN") setTwoFactorCode("");
          toast.error(
            errorCode === "INVALID_TWO_FACTOR_TOKEN"
              ? "Invalid 2FA code. Please try again."
              : "This transfer is above your high-value limit. Enter your 2FA code to confirm."
          );
          return;
        }
        toast.error(
          error instanceof Error
            ? error.message
            : "Failed to submit deposit. Please try again."
        );
      }
    } else {
      setIsProcessing(true);
      setTimeout(() => {
        setIsProcessing(false);
        toast.success("Withdrawal initiated successfully!");
      }, 2000);
    }
  };

  return (
    <div className="space-y-6 max-w-6xl mx-auto">
      {/* Header */}
      <div className="text-center mb-2">
        <h1 className="text-2xl font-bold bg-gradient-to-r from-blue-600 to-purple-600 bg-clip-text text-transparent">
          Send Funds
        </h1>
        <p className="text-gray-500 mt-2">Transfer crypto or cash instantly</p>
      </div>

      {/* Withdraw Type Selection */}
      <div className="bg-white rounded-2xl p-1 border border-gray-200 shadow-sm">
        <div className="flex space-x-1">
          <WithdrawMethodTab
            type="wallet"
            label="Wallet"
            active={withdrawType === "wallet"}
            onClick={() => setWithdrawType("wallet")}
            icon={<Send className="w-4 h-4" />}
          />
          <WithdrawMethodTab
            type="tag"
            label="Tag"
            active={withdrawType === "tag"}
            onClick={() => setWithdrawType("tag")}
            icon={<Tag className="w-4 h-4" />}
          />
          <WithdrawMethodTab
            type="fiat"
            label="Bank"
            active={withdrawType === "fiat"}
            onClick={() => setWithdrawType("fiat")}
            icon={<Banknote className="w-4 h-4" />}
          />
        </div>
      </div>

      <div className="space-y-4">
        {/* Asset Selection */}
        <div className="bg-white rounded-2xl p-5 border border-gray-200 shadow-sm">
          <label className="flex items-center space-x-2 text-sm font-semibold text-gray-700 mb-3">
            <Coins className="w-4 h-4 text-blue-500" />
            <span>Select Asset</span>
          </label>
          <div className="relative">
            <select
              value={selectedBalance?.id ?? ""}
              onChange={(e) =>
                setSelectedBalance(
                  balances.find((b) => b.id.toString() === e.target.value) ||
                  null
                )
              }
              className="w-full p-3 border border-gray-300 rounded-xl appearance-none bg-white focus:ring-2 focus:ring-blue-500 focus:border-transparent"
            >
              <option value="">Choose cryptocurrency</option>
              {balances.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.token_name} ({b.token_symbol}) -{" "}
                  {formatCrypto(Number(b.amount), b.token_symbol)}
                </option>
              ))}
            </select>
            <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
          </div>
          {chains.length > 0 && (
            <div className="relative mt-3">
              <select
                value={selectedChain}
                onChange={(e) => setSelectedChain(e.target.value)}
                aria-label="Chain"
                className="w-full p-3 border border-gray-300 rounded-xl appearance-none bg-white focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              >
                {chains.map((c) => (
                  <option key={c.id} value={c.name}>
                    {c.name} ({c.symbol})
                  </option>
                ))}
              </select>
              <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
            </div>
          )}
        </div>

        {/* Amount Input */}
        {selectedBalance && (
          <div className="bg-white rounded-2xl p-5 border border-gray-200 shadow-sm">
            <label className="flex items-center space-x-2 text-sm font-semibold text-gray-700 mb-3">
              <Zap className="w-4 h-4 text-green-500" />
              <span>Amount</span>
            </label>
            <div className="space-y-3">
              <div className="relative">
                <input
                  type="number"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  placeholder="0.00"
                  className="w-full p-4 text-lg border border-gray-300 rounded-xl focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                />
                <div className="absolute right-3 top-1/2 -translate-y-1/2 flex items-center space-x-2">
                  <span className="text-sm text-gray-500 font-medium">
                    {selectedBalance.token_symbol}
                  </span>
                  <button
                    type="button"
                    onClick={() => setAmount(maxAmount.toString())}
                    className="px-3 py-1 text-xs bg-blue-100 text-blue-600 rounded-lg font-medium hover:bg-blue-200 transition-colors"
                  >
                    MAX
                  </button>
                </div>
              </div>
              <div className="flex justify-between text-sm">
                <span className="text-gray-500">
                  Balance:{" "}
                  {formatCrypto(balance, selectedBalance.token_symbol)}
                </span>
                {amount && balance > 0 && (
                  <span className="text-gray-600">
                    ≈{" "}
                    {formatCurrency(
                      (inputAmount / balance) *
                      Number(selectedBalance.usd_value)
                    )}
                  </span>
                )}
              </div>
              <div className="flex justify-between text-sm">
                <span className="text-gray-500">
                  Max withdrawable:{" "}
                  {formatCrypto(maxAmount, selectedBalance.token_symbol)}
                </span>
                <span className="text-gray-400">
                  Reserved for fees:{" "}
                  {formatCrypto(reservedForFees, selectedBalance.token_symbol)}
                </span>
              </div>
            </div>
          </div>
        )}

        {/* Recipient Details */}
        {selectedBalance && (
          <div className="bg-white rounded-2xl p-5 border border-gray-200 shadow-sm">
            <label className="flex items-center space-x-2 text-sm font-semibold text-gray-700 mb-3">
              <Send className="w-4 h-4 text-purple-500" />
              <span>
                {withdrawType === "wallet"
                  ? "Recipient Address"
                  : withdrawType === "tag"
                    ? "Recipient Tag"
                    : "Bank Details"}
              </span>
            </label>

            {withdrawType === "wallet" && (
              <input
                type="text"
                value={recipientAddress}
                onChange={(e) => setRecipientAddress(e.target.value)}
                placeholder="Enter wallet address (0x...)"
                className="w-full p-4 border border-gray-300 rounded-xl focus:ring-2 focus:ring-blue-500 focus:border-transparent font-mono text-sm"
              />
            )}

            {withdrawType === "tag" && (
              <div className="relative">
                <div className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400">
                  @
                </div>
                <input
                  type="text"
                  value={recipientTag}
                  onChange={(e) => setRecipientTag(e.target.value)}
                  placeholder="username"
                  className="w-full p-4 pl-8 border border-gray-300 rounded-xl focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                />
              </div>
            )}

            {withdrawType === "fiat" && (
              <div className="space-y-3">
                <input
                  type="text"
                  value={bankAccount}
                  onChange={(e) => setBankAccount(e.target.value)}
                  placeholder="Account Number"
                  className="w-full p-4 border border-gray-300 rounded-xl focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                />
                <select className="w-full p-4 border border-gray-300 rounded-xl focus:ring-2 focus:ring-blue-500 focus:border-transparent">
                  <option value="">Select Bank</option>
                  <option value="gtbank">GTBank</option>
                  <option value="access">Access Bank</option>
                  <option value="zenith">Zenith Bank</option>
                  <option value="first">First Bank</option>
                  <option value="uba">UBA</option>
                </select>
              </div>
            )}
          </div>
        )}

        {/* Fee Breakdown */}
        {selectedBalance && amount && (
          <div className="bg-gradient-to-r from-blue-50 to-purple-50 rounded-2xl p-5 border border-blue-200">
            <div className="flex items-center space-x-2 text-sm font-semibold text-gray-700 mb-3">
              <Info className="w-4 h-4 text-blue-500" />
              <span>Fee Breakdown</span>
            </div>
            {estimateError && (
              <p className="text-sm text-red-600">{estimateError}</p>
            )}
            {!estimate && !estimateError && isEstimating && (
              <p className="text-sm text-gray-500">Estimating fees...</p>
            )}
            {estimate && (
              <div className="space-y-2 text-sm">
                <div className="flex justify-between py-2 border-b border-blue-100">
                  <span className="text-gray-600">Network Fee</span>
                  <span className="font-semibold">
                    {formatCrypto(Number(estimate.networkFee.amount), selectedBalance.token_symbol)}
                  </span>
                </div>
                <div className="flex justify-between py-2 border-b border-blue-100">
                  <span className="text-gray-600">
                    Platform Fee ({estimate.platformFee.rate})
                  </span>
                  <span className="font-semibold">
                    {formatCrypto(Number(estimate.platformFee.amount), selectedBalance.token_symbol)}
                  </span>
                </div>
                <div className="flex justify-between pt-2 text-base font-bold text-gray-900">
                  <span>Total Fees</span>
                  <span>
                    {formatCrypto(Number(estimate.totalFee.amount), selectedBalance.token_symbol)}
                  </span>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Security Alert */}
        <div className="bg-gradient-to-r from-amber-50 to-orange-50 rounded-2xl p-4 border border-amber-200">
          <div className="flex items-start space-x-3">
            <Shield className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
            <div className="text-sm">
              <div className="font-semibold text-amber-800 mb-1">
                Security Notice
              </div>
              <ul className="text-amber-700 space-y-1">
                <li>• Transactions are irreversible once confirmed</li>
                <li>• Double-check all recipient details</li>
                <li>• Contact support for any issues</li>
              </ul>
            </div>
          </div>
        </div>

        {/* 2FA Confirmation (high-value transfers) */}
        {twoFactorRequired && (withdrawType === "tag" || withdrawType === "wallet") && (
          <div className="bg-white rounded-2xl p-5 border border-amber-300 shadow-sm space-y-3">
            <label className="flex items-center space-x-2 text-sm font-semibold text-gray-700">
              <Shield className="w-4 h-4 text-amber-500" />
              <span>Two-factor code required</span>
            </label>
            <p className="text-sm text-gray-500">
              This transfer is above your high-value limit. Enter the 6-digit code from your authenticator app or a backup code.
            </p>
            <input
              type="text"
              inputMode="text"
              autoComplete="one-time-code"
              value={twoFactorCode}
              onChange={(e) => setTwoFactorCode(e.target.value)}
              placeholder="123456"
              maxLength={32}
              className="w-full p-3 border border-gray-300 rounded-xl focus:ring-2 focus:ring-blue-500 focus:border-transparent"
            />
          </div>
        )}

        {/* Submit Button */}
        <button
          type="button"
          onClick={handleWithdraw}
          disabled={!isValidAmount || !isValidRecipient || isProcessing || !isTwoFactorReady}
          className={`w-full py-4 px-6 rounded-xl font-semibold transition-all duration-300 ${isValidAmount && isValidRecipient && !isProcessing && isTwoFactorReady
            ? "bg-gradient-to-r from-blue-600 to-purple-600 hover:from-blue-700 hover:to-purple-700 text-white shadow-lg hover:shadow-xl transform hover:-translate-y-0.5"
            : "bg-gray-200 text-gray-500 cursor-not-allowed"
            }`}
        >
          {isProcessing ? (
            <div className="flex items-center justify-center space-x-2">
              <div className="w-5 h-5 border-2 border-white border-t-transparent rounded-full animate-spin" />
              <span>Processing Transaction...</span>
            </div>
          ) : (
            <div className="flex items-center justify-center space-x-2">
              <ArrowUpRight className="w-5 h-5" />
              <span>
                {withdrawType === "wallet"
                  ? "Send to Wallet"
                  : withdrawType === "tag"
                    ? "Send to Tag"
                    : "Withdraw to Bank"}
              </span>
            </div>
          )}
        </button>
      </div>
    </div>
  );
};

// Enhanced Withdraw Method Tab
const WithdrawMethodTab: React.FC<{
  type: WithdrawType;
  label: string;
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
}> = ({ label, active, onClick, icon }) => (
  <button
    type="button"
    onClick={onClick}
    className={`flex-1 flex items-center justify-center space-x-2 py-3 px-4 rounded-xl font-medium transition-all duration-300 ${active
      ? "bg-gradient-to-r from-blue-500 to-purple-500 text-white shadow-sm"
      : "text-gray-500 hover:text-gray-700 hover:bg-gray-50"
      }`}
  >
    {icon}
    <span>{label}</span>
  </button>
);

export default WithdrawView;
