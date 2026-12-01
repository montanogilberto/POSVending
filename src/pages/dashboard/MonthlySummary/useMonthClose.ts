import { useCallback, useEffect, useState } from 'react';
import { useIonAlert } from '@ionic/react';
import { FundsLocation, MonthClose, monthCloseApi } from '../../../api/monthCloseApi';
import { canAccess } from '../../../config/rolePermissions';
import { useUser } from '../../../contexts/UserContext';
import type { MonthlyProfit } from '../../../utils/monthlyProfit';
import { MonthPeriod, currentPeriod, periodKey } from '../../../utils/monthPeriod';
import { notifyDataChanged } from '../../../utils/refreshBus';

const round2 = (n: number) => Math.round(n * 100) / 100;
const parseAmount = (s: string) => (s.trim() === '' ? NaN : Number(s));

/**
 * Cierre de mes: staff declares where the month's money is (efectivo / cuenta / mixto),
 * an administrator approves or rejects. Re-read when `refreshToken` changes.
 */
export const useMonthClose = (
  period: MonthPeriod,
  profit: MonthlyProfit | null,
  refreshToken: number,
  showToast: (msg: string, color?: string) => void,
) => {
  const { companyId, userId, roleCode } = useUser();
  const [presentAlert] = useIonAlert();
  const key = `${companyId}:${periodKey(period)}`;

  // `key` marks the month the row belongs to: another month's close is never shown.
  const [state, setState] = useState<{ key: string; close: MonthClose | null } | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const [location, setLocation] = useState<FundsLocation | null>(null);
  const [cash, setCash] = useState('');
  const [bank, setBank] = useState('');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [reviewing, setReviewing] = useState<'approve' | 'reject' | null>(null);

  useEffect(() => {
    if (!companyId) return undefined;
    const controller = new AbortController();
    setFailedKey(null);
    monthCloseApi.one(companyId, period.year, period.month, controller.signal)
      .then((close) => { if (!controller.signal.aborted) setState({ key, close }); })
      .catch((err) => {
        if (controller.signal.aborted) return;
        console.warn('[MonthClose] load failed:', err);
        setFailedKey(key);
      });
    return () => controller.abort();
  }, [companyId, period.year, period.month, key, refreshToken]);

  const close = state?.key === key ? state.close : null;
  const loaded = state?.key === key;
  const failed = !loaded && failedKey === key;

  // New month → empty form, pre-filled with the month's profit as the single amount.
  const expected = profit ? round2(profit.profit) : 0;
  useEffect(() => {
    setLocation(null);
    setCash('');
    setBank('');
    setNotes('');
  }, [key]);

  const cashN = location === 'BANK' ? 0 : parseAmount(cash);
  const bankN = location === 'CASH' ? 0 : parseAmount(bank);
  const declared = round2((Number.isFinite(cashN) ? cashN : 0) + (Number.isFinite(bankN) ? bankN : 0));
  const amountsValid = profit !== null && location !== null && Number.isFinite(cashN) && Number.isFinite(bankN) && cashN >= 0 && bankN >= 0
    && (location !== 'MIXED' || (cashN > 0 && bankN > 0));

  const now = currentPeriod();
  const isFuture = period.year > now.year || (period.year === now.year && period.month > now.month);
  const isCurrentMonth = period.year === now.year && period.month === now.month;
  const canSubmit = canAccess(roleCode, 'accounting');
  const isAdmin = roleCode === 'admin';
  const formOpen = loaded && (!close || close.status === 'REJECTED') && canSubmit && !isFuture;

  const changeLocation = useCallback((next: FundsLocation) => {
    setLocation(next);
    const suggested = expected > 0 ? String(expected) : '';
    if (next === 'CASH' && cash === '') setCash(suggested);
    if (next === 'BANK' && bank === '') setBank(suggested);
  }, [expected, cash, bank]);

  const submit = useCallback(async () => {
    if (!profit || !location || !amountsValid || submitting) return;
    setSubmitting(true);
    try {
      const saved = await monthCloseApi.submit({
        companyId,
        periodYear: period.year,
        periodMonth: period.month,
        netSalesMXN: round2(profit.netSales),
        totalExpensesMXN: round2(profit.netSales - profit.profit),
        netProfitMXN: expected,
        fundsLocation: location,
        cashAmountMXN: round2(cashN),
        bankAmountMXN: round2(bankN),
        notes: notes.trim() || undefined,
        submittedByUserId: userId,
      });
      setState({ key, close: saved });
      showToast('Cierre enviado a aprobación', 'success');
      notifyDataChanged('monthClose:submit');
    } catch (err) {
      console.error('[MonthClose] submit failed:', err);
      showToast(err instanceof Error && err.message ? err.message : 'No se pudo enviar el cierre', 'danger');
    } finally {
      setSubmitting(false);
    }
  }, [profit, amountsValid, submitting, companyId, period, expected, location, cashN, bankN, notes, userId, key, showToast]);

  const review = useCallback(async (action: 'approve' | 'reject', reason?: string) => {
    if (!close || reviewing) return;
    setReviewing(action);
    try {
      const saved = action === 'approve'
        ? await monthCloseApi.approve(companyId, close.monthCloseId, userId)
        : await monthCloseApi.reject(companyId, close.monthCloseId, userId, reason ?? '');
      setState({ key, close: saved });
      showToast(action === 'approve' ? 'Cierre de mes aprobado' : 'Cierre rechazado', action === 'approve' ? 'success' : 'warning');
      notifyDataChanged(`monthClose:${action}`);
    } catch (err) {
      console.error(`[MonthClose] ${action} failed:`, err);
      showToast(err instanceof Error && err.message ? err.message : 'No se pudo guardar la revisión', 'danger');
    } finally {
      setReviewing(null);
    }
  }, [close, reviewing, companyId, userId, key, showToast]);

  const approve = useCallback(() => {
    presentAlert({
      header: 'Aprobar cierre de mes',
      message: 'Confirmas que el dinero declarado está donde se indica. Un cierre aprobado ya no se puede modificar.',
      buttons: [
        { text: 'Cancelar', role: 'cancel' },
        { text: 'Aprobar', role: 'confirm', handler: () => { review('approve'); } },
      ],
    });
  }, [presentAlert, review]);

  const reject = useCallback(() => {
    presentAlert({
      header: 'Rechazar cierre',
      inputs: [{ name: 'reason', type: 'textarea', placeholder: 'Motivo del rechazo', attributes: { maxlength: 300 } }],
      buttons: [
        { text: 'Cancelar', role: 'cancel' },
        {
          text: 'Rechazar',
          role: 'confirm',
          handler: (values: { reason?: string }) => {
            const reason = values?.reason?.trim();
            if (!reason) { showToast('Indica el motivo del rechazo.', 'warning'); return false; }
            review('reject', reason);
            return true;
          },
        },
      ],
    });
  }, [presentAlert, review, showToast]);

  return {
    close,
    loading: !loaded && !failed,
    failed,
    formOpen,
    isAdmin,
    profitReady: profit !== null,
    isFuture,
    isCurrentMonth,
    expected,
    declared,
    difference: round2(declared - expected),
    location,
    changeLocation,
    cash, setCash,
    bank, setBank,
    notes, setNotes,
    amountsValid,
    submit,
    submitting,
    approve,
    reject,
    reviewing,
  };
};

export type MonthCloseVM = ReturnType<typeof useMonthClose>;
