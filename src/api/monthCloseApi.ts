import { API_BASE_URL } from '../utils/appEnv';

/** Where the month's money is: efectivo, cuenta bancaria o mixto. */
export type FundsLocation = 'CASH' | 'BANK' | 'MIXED';
export type MonthCloseStatus = 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED';

/** dbo.monthCloses row (factory PRD: Agent_POSGMO/posgmo-factory/tests/prd_monthClose.json). */
export interface MonthClose {
  monthCloseId: number;
  companyId: number;
  periodYear: number;
  periodMonth: number;
  netSalesMXN: number;
  totalExpensesMXN: number;
  netProfitMXN: number;
  fundsLocation: FundsLocation;
  cashAmountMXN: number;
  bankAmountMXN: number;
  notes?: string | null;
  status: MonthCloseStatus;
  submittedByUserId: number;
  submittedByName?: string | null;
  submittedAt: string;
  reviewedByUserId?: number | null;
  reviewedByName?: string | null;
  reviewedAt?: string | null;
  rejectReason?: string | null;
}

export interface SubmitMonthClosePayload {
  companyId: number;
  periodYear: number;
  periodMonth: number;
  netSalesMXN: number;
  totalExpensesMXN: number;
  netProfitMXN: number;
  fundsLocation: FundsLocation;
  cashAmountMXN: number;
  bankAmountMXN: number;
  notes?: string;
  submittedByUserId: number;
}

// ACTION_ROUTER helper — every operation uses this shape
async function callMonthClosesApi(action: string, fields: object, signal?: AbortSignal) {
  console.log('[MonthCloseApi]', action);
  const res = await fetch(`${API_BASE_URL}/monthCloses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ monthCloses: [{ action, ...fields }] }),
    signal,
  });
  const data = await res.json().catch(() => null);
  // Rule failures: 4xx with { error } (SP) or { detail } (FastAPI guard), Spanish text.
  if (!res.ok) {
    const message = data?.error ?? (typeof data?.detail === 'string' ? data.detail : null);
    throw new Error(res.status === 403 && !data?.error ? 'No tienes permiso para esta acción.' : message ?? `Error ${res.status}`);
  }
  return data;
}

const firstRow = (data: { monthCloses?: MonthClose[] }): MonthClose | null => data?.monthCloses?.[0] ?? null;

export const monthCloseApi = {
  /** The close of one month, or null when it has none yet. */
  one: async (companyId: number, periodYear: number, periodMonth: number, signal?: AbortSignal) =>
    firstRow(await callMonthClosesApi('one', { companyId, periodYear, periodMonth }, signal)),

  submit: async (payload: SubmitMonthClosePayload) =>
    firstRow(await callMonthClosesApi('submit', payload)),

  approve: async (companyId: number, monthCloseId: number, reviewerUserId: number) =>
    firstRow(await callMonthClosesApi('approve', { companyId, monthCloseId, reviewerUserId })),

  reject: async (companyId: number, monthCloseId: number, reviewerUserId: number, rejectReason: string) =>
    firstRow(await callMonthClosesApi('reject', { companyId, monthCloseId, reviewerUserId, rejectReason })),
};
