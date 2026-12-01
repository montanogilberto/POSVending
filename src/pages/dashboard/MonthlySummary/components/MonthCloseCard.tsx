import React from 'react';
import {
  IonButton, IonCard, IonCardContent, IonInput, IonLabel, IonSegment, IonSegmentButton,
  IonSpinner, IonTextarea,
} from '@ionic/react';
import type { FundsLocation, MonthClose } from '../../../../api/monthCloseApi';
import StatusBadge from '../../../../components/ui/StatusBadge';
import { MONTH_CLOSE_STATUS } from '../../../../components/ui/statusMaps';
import { fmtMXN, mxDate } from '../../../../utils/format';
import type { MonthCloseVM } from '../useMonthClose';

const LOCATION_LABEL: Record<FundsLocation, string> = {
  CASH: 'Efectivo',
  BANK: 'En cuenta',
  MIXED: 'Mixto',
};

const Money: React.FC<{ label: string; amount: number; strong?: boolean }> = ({ label, amount, strong }) => (
  <div className={`profit-row${strong ? ' profit-row-strong' : ''}`}>
    <span>{label}</span>
    <span className={amount < 0 ? 'profit-negative' : undefined}>
      {amount < 0 ? '−' : ''}{fmtMXN(Math.abs(amount))}
    </span>
  </div>
);

const Difference: React.FC<{ amount: number }> = ({ amount }) => (
  <div className="profit-row">
    <span>Diferencia vs. utilidad</span>
    <span className={amount === 0 ? 'profit-positive' : 'profit-negative'}>
      {amount === 0 ? 'Cuadra' : `${amount < 0 ? '−' : '+'}${fmtMXN(Math.abs(amount))}`}
    </span>
  </div>
);

/** A submitted close: what was declared, its status and the admin's decision. */
const CloseSummary: React.FC<{ close: MonthClose; vm: MonthCloseVM }> = ({ close, vm }) => {
  const declared = Number(close.cashAmountMXN) + Number(close.bankAmountMXN);
  return (
    <>
      <div className="month-close-status">
        <StatusBadge status={close.status} map={MONTH_CLOSE_STATUS} />
        <span className="profit-note">
          {LOCATION_LABEL[close.fundsLocation] ?? close.fundsLocation}
        </span>
      </div>
      <Money label="Utilidad al cerrar" amount={Number(close.netProfitMXN)} strong />
      {close.fundsLocation !== 'BANK' && <Money label="Efectivo contado" amount={Number(close.cashAmountMXN)} />}
      {close.fundsLocation !== 'CASH' && <Money label="En cuenta" amount={Number(close.bankAmountMXN)} />}
      <Difference amount={Math.round((declared - Number(close.netProfitMXN)) * 100) / 100} />
      {close.notes && <p className="profit-note">Nota: {close.notes}</p>}
      <p className="profit-note">
        Enviado por {close.submittedByName ?? `usuario ${close.submittedByUserId}`} el {mxDate(close.submittedAt)}
      </p>
      {close.reviewedAt && (
        <p className="profit-note">
          {close.status === 'APPROVED' ? 'Aprobado' : 'Revisado'} por{' '}
          {close.reviewedByName ?? `usuario ${close.reviewedByUserId}`} el {mxDate(close.reviewedAt)}
        </p>
      )}
      {close.status === 'REJECTED' && close.rejectReason && (
        <p className="profit-note profit-negative">Motivo del rechazo: {close.rejectReason}</p>
      )}

      {close.status === 'PENDING_APPROVAL' && (vm.isAdmin ? (
        <div className="month-close-actions">
          <IonButton fill="outline" color="danger" onClick={vm.reject} disabled={!!vm.reviewing}>
            {vm.reviewing === 'reject' ? <IonSpinner name="dots" /> : 'Rechazar'}
          </IonButton>
          <IonButton color="success" onClick={vm.approve} disabled={!!vm.reviewing}>
            {vm.reviewing === 'approve' ? <IonSpinner name="dots" /> : 'Aprobar cierre'}
          </IonButton>
        </div>
      ) : (
        <p className="profit-note">Esperando la aprobación de un administrador.</p>
      ))}
    </>
  );
};

/** The declaration form: where the money is, and how much. */
const CloseForm: React.FC<{ vm: MonthCloseVM }> = ({ vm }) => (
  <div className="month-close-form">
    {vm.isCurrentMonth && (
      <p className="profit-note">El mes sigue en curso: las cifras pueden cambiar antes de terminar.</p>
    )}
    {vm.profitReady ? (
      <Money label="Utilidad del mes" amount={vm.expected} strong />
    ) : (
      <p className="profit-note">Se necesita la utilidad completa (asientos manuales incluidos) para cerrar el mes.</p>
    )}
    <p className="month-close-question">¿Dónde está el dinero?</p>
    <IonSegment
      value={vm.location ?? undefined}
      onIonChange={(e) => vm.changeLocation(e.detail.value as FundsLocation)}
      disabled={vm.submitting}
    >
      {(Object.keys(LOCATION_LABEL) as FundsLocation[]).map((loc) => (
        <IonSegmentButton key={loc} value={loc}>
          <IonLabel>{LOCATION_LABEL[loc]}</IonLabel>
        </IonSegmentButton>
      ))}
    </IonSegment>

    {vm.location && vm.location !== 'BANK' && (
      <IonInput
        className="month-close-input"
        label="Efectivo contado"
        labelPlacement="stacked"
        fill="outline"
        type="number"
        inputmode="decimal"
        min="0"
        placeholder="0.00"
        value={vm.cash}
        onIonInput={(e) => vm.setCash(String(e.detail.value ?? ''))}
        disabled={vm.submitting}
      />
    )}
    {vm.location && vm.location !== 'CASH' && (
      <IonInput
        className="month-close-input"
        label="Saldo verificado en cuenta"
        labelPlacement="stacked"
        fill="outline"
        type="number"
        inputmode="decimal"
        min="0"
        placeholder="0.00"
        value={vm.bank}
        onIonInput={(e) => vm.setBank(String(e.detail.value ?? ''))}
        disabled={vm.submitting}
      />
    )}
    {vm.location && (
      <>
        <Money label="Total declarado" amount={vm.declared} />
        <Difference amount={vm.difference} />
        <IonTextarea
          className="month-close-input"
          label="Nota (opcional)"
          labelPlacement="stacked"
          fill="outline"
          autoGrow
          maxlength={500}
          placeholder={vm.difference !== 0 ? 'Explica la diferencia' : undefined}
          value={vm.notes}
          onIonInput={(e) => vm.setNotes(String(e.detail.value ?? ''))}
          disabled={vm.submitting}
        />
      </>
    )}
    {vm.location === 'MIXED' && !vm.amountsValid && (
      <p className="profit-note">En mixto, captura un monto mayor a cero en efectivo y en cuenta.</p>
    )}
    <IonButton expand="block" onClick={vm.submit} disabled={!vm.amountsValid || vm.submitting}>
      {vm.submitting ? <IonSpinner name="dots" /> : 'Enviar a aprobación'}
    </IonButton>
  </div>
);

const MonthCloseCard: React.FC<{ vm: MonthCloseVM }> = ({ vm }) => (
  <IonCard className="dashboard-summary-card">
    <IonCardContent className="summary-card-content">
      <div className="summary-card-title">CIERRE DE MES</div>
      {vm.loading && <div className="profit-loading"><IonSpinner name="dots" /> Cargando cierre…</div>}
      {vm.failed && <p className="profit-note profit-negative">No se pudo leer el cierre de este mes.</p>}
      {vm.close && <CloseSummary close={vm.close} vm={vm} />}
      {vm.formOpen && (
        <>
          {vm.close?.status === 'REJECTED' && <p className="month-close-question">Corrige y vuelve a enviar</p>}
          <CloseForm vm={vm} />
        </>
      )}
      {!vm.loading && !vm.failed && !vm.close && !vm.formOpen && (
        <p className="profit-note">
          {vm.isFuture ? 'Este mes aún no empieza.' : 'Este mes no tiene cierre registrado.'}
        </p>
      )}
    </IonCardContent>
  </IonCard>
);

export default MonthCloseCard;
