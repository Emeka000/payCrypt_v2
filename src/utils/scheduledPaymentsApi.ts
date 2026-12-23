import { apiClient } from "./api";
import { ApiContractError } from "./apiContracts";

export type ScheduledPaymentStatus =
  | "pending"
  | "processing"
  | "completed"
  | "failed"
  | "cancelled"
  | "paused";

export interface ScheduledPayment {
  id: number;
  recipient_tag: string;
  amount: number;
  asset: string;
  memo: string | null;
  scheduled_at: string;
  status: ScheduledPaymentStatus;
  created_at?: string;
}

export interface CreateScheduledPaymentRequest {
  recipientTag: string;
  amount: number;
  asset?: string;
  memo?: string;
  scheduledAt: string; // ISO 8601 date-time
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseScheduledPayment = (value: unknown, path: string): ScheduledPayment => {
  const contract = "scheduled payment";
  if (!isRecord(value) || value.id === undefined || value.id === null) {
    throw new ApiContractError(contract, path, value);
  }
  return {
    id: Number(value.id),
    recipient_tag: String(value.recipient_tag ?? ""),
    amount: Number(value.amount),
    asset: String(value.asset ?? "XLM"),
    memo: typeof value.memo === "string" ? value.memo : null,
    scheduled_at: String(value.scheduled_at ?? ""),
    status: (value.status as ScheduledPaymentStatus) ?? "pending",
    created_at: typeof value.created_at === "string" ? value.created_at : undefined,
  };
};

export const scheduledPaymentsApi = {
  async create(request: CreateScheduledPaymentRequest): Promise<ScheduledPayment> {
    const response = await apiClient.post<unknown>("/scheduled-payments", request);
    if (!isRecord(response)) {
      throw new ApiContractError("create scheduled payment response", "$", response);
    }
    return parseScheduledPayment(response.scheduledPayment, "$.scheduledPayment");
  },

  async list(status?: ScheduledPaymentStatus): Promise<ScheduledPayment[]> {
    const query = status ? `?status=${encodeURIComponent(status)}` : "";
    const response = await apiClient.get<unknown>(`/scheduled-payments${query}`);
    if (!isRecord(response) || !Array.isArray(response.payments)) {
      throw new ApiContractError("scheduled payments list response", "$.payments", response);
    }
    return response.payments.map((payment, index) =>
      parseScheduledPayment(payment, `$.payments[${index}]`)
    );
  },

  async cancel(id: number): Promise<ScheduledPayment> {
    const response = await apiClient.patch<unknown>(`/scheduled-payments/${id}/cancel`);
    if (!isRecord(response)) {
      throw new ApiContractError("cancel scheduled payment response", "$", response);
    }
    return parseScheduledPayment(response.scheduledPayment, "$.scheduledPayment");
  },
};
