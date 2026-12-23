import React, { useCallback, useEffect, useState } from "react";
import { CalendarClock, Loader2, XCircle } from "lucide-react";
import toast from "react-hot-toast";
import {
  scheduledPaymentsApi,
  type ScheduledPayment,
} from "../../utils/scheduledPaymentsApi";

// Mirrors the backend limit in backend/schemas/scheduledPayment.js.
const MAX_SCHEDULE_DAYS = 30;
const RECIPIENT_TAG_PATTERN = /^[a-zA-Z0-9_]{3,20}$/;

// datetime-local inputs take local wall-clock time without a timezone suffix.
const toLocalInputValue = (date: Date): string => {
  const offset = date.getTimezoneOffset() * 60000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
};

const errorMessage = (error: unknown, fallback: string): string =>
  error instanceof Error && error.message ? error.message : fallback;

const ScheduledPaymentsView: React.FC = () => {
  const [recipientTag, setRecipientTag] = useState("");
  const [amount, setAmount] = useState("");
  const [memo, setMemo] = useState("");
  const [scheduledAt, setScheduledAt] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const [payments, setPayments] = useState<ScheduledPayment[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [cancellingId, setCancellingId] = useState<number | null>(null);

  const now = new Date();
  const minScheduledAt = toLocalInputValue(now);
  const maxScheduledAt = toLocalInputValue(
    new Date(now.getTime() + MAX_SCHEDULE_DAYS * 24 * 60 * 60 * 1000)
  );

  const loadPayments = useCallback(async () => {
    setIsLoading(true);
    setLoadError(null);
    try {
      setPayments(await scheduledPaymentsApi.list("pending"));
    } catch (error) {
      setLoadError(
        errorMessage(error, "Unable to load scheduled payments. Please try again.")
      );
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadPayments();
  }, [loadPayments]);

  const validate = (): string | null => {
    if (!RECIPIENT_TAG_PATTERN.test(recipientTag.trim())) {
      return "Recipient tag must be 3-20 letters, numbers or underscores.";
    }
    const parsedAmount = Number(amount);
    if (!amount || !Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      return "Amount must be greater than 0.";
    }
    if (memo.length > 28) {
      return "Memo must be 28 characters or less.";
    }
    if (!scheduledAt) {
      return "Choose a date and time for the payment.";
    }
    const scheduledDate = new Date(scheduledAt);
    if (Number.isNaN(scheduledDate.getTime()) || scheduledDate <= new Date()) {
      return "Scheduled time must be in the future.";
    }
    if (scheduledDate.getTime() > Date.now() + MAX_SCHEDULE_DAYS * 24 * 60 * 60 * 1000) {
      return `Scheduled time cannot be more than ${MAX_SCHEDULE_DAYS} days from now.`;
    }
    return null;
  };

  const handleSchedule = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const validationError = validate();
    setFormError(validationError);
    if (validationError) return;

    setIsSubmitting(true);
    try {
      const created = await scheduledPaymentsApi.create({
        recipientTag: recipientTag.trim(),
        amount: Number(amount),
        asset: "XLM",
        memo: memo.trim() || undefined,
        scheduledAt: new Date(scheduledAt).toISOString(),
      });
      toast.success("Payment scheduled");
      setRecipientTag("");
      setAmount("");
      setMemo("");
      setScheduledAt("");
      setPayments((prev) => [...prev, created].sort((a, b) => a.scheduled_at.localeCompare(b.scheduled_at)));
    } catch (error) {
      const message = errorMessage(error, "Unable to schedule payment. Please try again.");
      setFormError(message);
      toast.error(message);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCancel = async (payment: ScheduledPayment) => {
    setCancellingId(payment.id);
    try {
      await scheduledPaymentsApi.cancel(payment.id);
      setPayments((prev) => prev.filter((item) => item.id !== payment.id));
      toast.success("Scheduled payment cancelled");
    } catch (error) {
      toast.error(errorMessage(error, "Unable to cancel scheduled payment."));
    } finally {
      setCancellingId(null);
    }
  };

  return (
    <div className="max-w-4xl mx-auto p-4 md:p-6 space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Schedule Payment</h1>
        <p className="text-sm text-gray-500">
          Send a payment to another Tagged user at a future date and time (up to {MAX_SCHEDULE_DAYS} days ahead).
        </p>
      </div>

      <form
        onSubmit={handleSchedule}
        className="bg-white rounded-xl shadow-sm border border-gray-200 p-4 md:p-6 space-y-4"
        aria-label="Schedule payment"
      >
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <label className="flex flex-col gap-1 text-sm font-medium text-gray-700">
            Recipient tag
            <input
              type="text"
              value={recipientTag}
              onChange={(event) => setRecipientTag(event.target.value)}
              placeholder="bob"
              className="rounded-lg border border-gray-300 px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500"
              required
            />
          </label>

          <label className="flex flex-col gap-1 text-sm font-medium text-gray-700">
            Amount (XLM)
            <input
              type="number"
              min="0"
              step="any"
              value={amount}
              onChange={(event) => setAmount(event.target.value)}
              placeholder="0.00"
              className="rounded-lg border border-gray-300 px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500"
              required
            />
          </label>

          <label className="flex flex-col gap-1 text-sm font-medium text-gray-700">
            Date and time
            <input
              type="datetime-local"
              value={scheduledAt}
              min={minScheduledAt}
              max={maxScheduledAt}
              onChange={(event) => setScheduledAt(event.target.value)}
              className="rounded-lg border border-gray-300 px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500"
              required
            />
          </label>

          <label className="flex flex-col gap-1 text-sm font-medium text-gray-700">
            Memo (optional)
            <input
              type="text"
              value={memo}
              maxLength={28}
              onChange={(event) => setMemo(event.target.value)}
              placeholder="Monthly rent"
              className="rounded-lg border border-gray-300 px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </label>
        </div>

        {formError && (
          <p role="alert" className="text-sm text-red-600">
            {formError}
          </p>
        )}

        <button
          type="submit"
          disabled={isSubmitting}
          className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-white font-medium hover:bg-blue-700 disabled:opacity-60"
        >
          {isSubmitting && <Loader2 size={16} className="animate-spin" />}
          Schedule Payment
        </button>
      </form>

      <section className="space-y-3">
        <h2 className="text-lg font-semibold text-gray-900">Scheduled Payments</h2>

        {isLoading ? (
          <p className="text-sm text-gray-500">Loading scheduled payments…</p>
        ) : loadError ? (
          <div className="flex items-center justify-between gap-4 rounded-lg border border-red-200 bg-red-50 p-4">
            <p className="text-sm text-red-700">{loadError}</p>
            <button
              type="button"
              onClick={() => void loadPayments()}
              className="text-sm font-medium text-red-700 underline"
            >
              Retry
            </button>
          </div>
        ) : payments.length === 0 ? (
          <p className="text-sm text-gray-500">No pending scheduled payments.</p>
        ) : (
          <ul className="divide-y divide-gray-200 rounded-xl border border-gray-200 bg-white">
            {payments.map((payment) => (
              <li key={payment.id} className="flex items-center justify-between gap-4 p-4">
                <div className="flex items-start gap-3">
                  <CalendarClock size={20} className="mt-0.5 text-gray-500" />
                  <div>
                    <p className="font-medium text-gray-900">
                      {payment.amount} {payment.asset} to @{payment.recipient_tag}
                    </p>
                    <p className="text-sm text-gray-500">
                      {new Date(payment.scheduled_at).toLocaleString()}
                      {payment.memo ? ` · ${payment.memo}` : ""}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void handleCancel(payment)}
                  disabled={cancellingId === payment.id}
                  aria-label={`Cancel payment of ${payment.amount} ${payment.asset} to @${payment.recipient_tag}`}
                  className="inline-flex items-center gap-1 rounded-lg border border-red-200 px-3 py-1.5 text-sm font-medium text-red-600 hover:bg-red-50 disabled:opacity-60"
                >
                  {cancellingId === payment.id ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <XCircle size={14} />
                  )}
                  Cancel
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
};

export default ScheduledPaymentsView;
