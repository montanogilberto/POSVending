import { useEffect, useState } from 'react';
import { MonthClose, monthCloseApi } from '../../../api/monthCloseApi';
import { useUser } from '../../../contexts/UserContext';
import { MonthPeriod, periodKey, periodLabel, shiftPeriod } from '../../../utils/monthPeriod';

/**
 * Efectivo disponible proveniente del mes anterior: the money declared in the
 * previous month's close (efectivo + cuenta). Money is not reset on day 1 — the
 * month's result is measured on its own, but this is what it starts with.
 * Re-read when `refreshToken` changes.
 */
export const useCarryOver = (period: MonthPeriod, refreshToken: number) => {
  const { companyId } = useUser();
  const previous = shiftPeriod(period, -1);
  const key = `${companyId}:${periodKey(previous)}`;

  // `key` marks the month the row belongs to: another month's close is never shown.
  const [state, setState] = useState<{ key: string; close: MonthClose | null } | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!companyId) return undefined;
    const controller = new AbortController();
    setFailedKey(null);
    monthCloseApi.one(companyId, previous.year, previous.month, controller.signal)
      .then((close) => { if (!controller.signal.aborted) setState({ key, close }); })
      .catch((err) => {
        if (controller.signal.aborted) return;
        console.warn('[CarryOver] load failed:', err);
        setFailedKey(key);
      });
    return () => controller.abort();
  }, [companyId, previous.year, previous.month, key, refreshToken]);

  const loaded = state?.key === key;
  const close = loaded ? state.close : null;
  const failed = !loaded && failedKey === key;
  // A rejected close declares nothing: its figures were not accepted.
  const usable = close && close.status !== 'REJECTED' ? close : null;
  const cash = usable ? Number(usable.cashAmountMXN) : 0;
  const bank = usable ? Number(usable.bankAmountMXN) : 0;

  return {
    previousLabel: periodLabel(previous),
    loading: !loaded && !failed,
    failed,
    close,
    hasAmount: usable !== null,
    approved: usable?.status === 'APPROVED',
    cash,
    bank,
    total: Math.round((cash + bank) * 100) / 100,
  };
};

export type CarryOverVM = ReturnType<typeof useCarryOver>;
