import React from 'react';
import { IonCard, IonCardContent, IonSpinner } from '@ionic/react';
import StatusBadge from '../../../../components/ui/StatusBadge';
import { MONTH_CLOSE_STATUS } from '../../../../components/ui/statusMaps';
import { fmtMXN } from '../../../../utils/format';
import type { CarryOverVM } from '../useCarryOver';

/** KPI: efectivo disponible proveniente del mes anterior (its declared close). */
const CarryOverCard: React.FC<{ vm: CarryOverVM }> = ({ vm }) => (
  <IonCard className="dashboard-summary-card">
    <IonCardContent className="summary-card-content">
      <div className="summary-card-title">DISPONIBLE PROVENIENTE DE {vm.previousLabel.toUpperCase()}</div>
      {vm.loading && <div className="profit-loading"><IonSpinner name="dots" /> Cargando cierre anterior…</div>}
      {vm.failed && <p className="profit-note profit-negative">No se pudo leer el cierre de {vm.previousLabel}.</p>}

      {!vm.loading && !vm.failed && vm.hasAmount && (
        <>
          <div className="carry-over-amount">{fmtMXN(vm.total)}</div>
          {vm.cash > 0 && (
            <div className="profit-row"><span>Efectivo</span><span>{fmtMXN(vm.cash)}</span></div>
          )}
          {vm.bank > 0 && (
            <div className="profit-row"><span>En cuenta</span><span>{fmtMXN(vm.bank)}</span></div>
          )}
          {!vm.approved && vm.close && (
            <div className="month-close-status">
              <StatusBadge status={vm.close.status} map={MONTH_CLOSE_STATUS} />
              <span className="profit-note">Monto declarado, aún sin aprobar.</span>
            </div>
          )}
          <p className="profit-note">
            Dinero con el que arranca este mes. No se resta de la utilidad del mes: lo que se pague con él
            (p. ej. nómina) se registra como gasto de este mes.
          </p>
        </>
      )}

      {!vm.loading && !vm.failed && !vm.hasAmount && (
        <p className="profit-note">
          {vm.close?.status === 'REJECTED'
            ? `El cierre de ${vm.previousLabel} fue rechazado; corrígelo para ver el disponible.`
            : `${vm.previousLabel} no tiene cierre registrado.`}
        </p>
      )}
    </IonCardContent>
  </IonCard>
);

export default CarryOverCard;
