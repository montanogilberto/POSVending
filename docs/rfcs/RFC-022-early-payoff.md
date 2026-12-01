# RFC-022: Liquidar el préstamo por anticipado (capital pendiente + interés del periodo en curso)

> Estado: **APROBADO** 2026-11-29 con los valores por defecto de §8 para Q2–Q3; Q1 se decidió distinto (se permite en todos los préstamos); Q4 queda abierta. Implementado en `smartloans_backend` y la app (sin desplegar; ver §5).
> Autor: GMO. Alcance: `smartloans_backend` (`sp_loanPayments`, `sp_paymentIntents`, `loanPayments`, `modules/loanPayments.py`, `modules/loanContractText.py`) y la app GMO Prestamos (`src/pages/loans/LoanDetailPage.tsx`).
> Se discute contra `docs/p2p-direct-payments-architecture.md`. Cambia cuánto debe el acreditado para cerrar el préstamo y qué se hace con el interés futuro. Es dominio de pagos, así que necesita RFC.
> Convive con RFC-019 (interés posterior al plazo), RFC-020 (frecuencia) y RFC-021 (opciones de pago mensual). Al aprobarse, enmienda el backlog §16 y el changelog de la arquitectura.

## 1. Contexto (código al 2026-11-29, leído de los repos; la BD viva no se consultó)

- La arquitectura ya prevé el tipo `PAYOFF` en `paymentIntents.intentType` y en `loanPayments.paymentType` (§3, D14), y la pantalla 6.3 menciona "liquidar".
- `sql/sp_loanPayments.sql` (backend, generado por posgmo-factory el 2026-11-28) ya implementa `declare` y `confirm` para `PAYOFF`. Al confirmar, marca como `paid` todas las cuotas no pagadas. Según su encabezado, **no se ha ejecutado en ninguna BD**.
- El `statement` de ese SP calcula `payoffAmount = Σ amount` de las cuotas no pagadas, **incluido el interés de los meses futuros**, sin descuento por pago anticipado (nota en el encabezado del SP).
- `declare` acepta el monto si difiere del `expectedAmountMXN` del intent en ±$1.00. Exige clave de rastreo y fecha de pago dentro de los últimos 30 días.
- La app **no usa** `loanPayments`. El botón "Pagar" de `LoanDetailPage.tsx` llama a `/automated-payments/pay-spei`, que debita la billetera del prestatario y marca la cuota como pagada sin que el prestamista confirme. Este RFC no cambia ese botón (ver §9).
- `settle_loan_if_paid` (`modules/loanPayments.py`) cierra el préstamo cuando todas las cuotas están `paid`. En un plan `interest_free` no lo cierra si queda interés posterior al plazo devengado sin facturar.
- El contrato (`loanContractText.py`) no tiene una cláusula de pago anticipado. Sólo trata el vencimiento anticipado por mora (SÉPTIMA ii). El pagaré tampoco la tiene.

## 2. Problema

1. El prestatario no tiene forma de liquidar el préstamo antes del plazo.
2. Con la fórmula actual del SP, liquidar en el mes 1 cuesta lo mismo que pagar todas las cuotas. El prestatario pagaría interés por meses en los que ya no usa el dinero.
3. Pagar todo de una vez es una transferencia grande. Tiene que seguir siendo SPEI directo de prestatario a prestamista, con confirmación humana (D5) y sin que el sistema dé nada por pagado por su cuenta.

## 3. Propuesta

### 3.1 Monto para liquidar

```
payoff = capital pendiente
       + interés de cada cuota no pagada cuyo periodo ya empezó
       + (interest_free) interés posterior al plazo devengado y sin facturar a hoy
```

- **Capital pendiente** = `Σ principal` de las cuotas no pagadas, sin contar las de interés posterior al plazo (RFC-019).
- **Dónde se calcula**: `modules/automatedPayments.compute_payoff` (pura, con pruebas en `tests/test_loan_payoff.py`). La usan `statement`, la creación del intent y `declare`.
- **Periodo de una cuota**: va del día siguiente al vencimiento de la cuota anterior (o del desembolso, si es la primera) hasta su `dueDate`. Un periodo "ya empezó" si ese primer día es hoy o anterior (hora de México).
- Sin atraso, esto da el **capital pendiente más el interés de la cuota en curso**. Con cuotas vencidas, también se cobra el interés de esas cuotas.
- Las cuotas de interés posterior al plazo ya facturadas (RFC-019) se suman completas.
- **El interés de los periodos que no han empezado no se cobra.** Ese monto es el `interestWaivedAmount`.
- El interés se toma de la columna `interest` de cada cuota. Así la regla sirve para préstamos con tasa anual sobre saldo (`amortization`) y para préstamos con tasa mensual fija (`flat_schedule`) sin volver a calcular nada.
- Por defecto, el interés del periodo en curso no se prorratea por días (ver Q2).

**Ejemplos**

| Préstamo | Cuándo | Liquidar | Interés que se deja de cobrar |
|---|---|---|---|
| $500, 3 cuotas de $170.01 (interés $5.00 / $3.35 / $1.68) | Antes de la cuota 1 | $500.00 + $5.00 = **$505.00** | $5.03 |
| Igual | Cuota 1 pagada, antes de la 2 | $334.99 + $3.35 = **$338.34** | $1.68 |
| $500, 12 % mensual fija, 3 meses (RFC-021: $226.67 ×2 + $226.66) | Antes de la cuota 1 | $500.00 + $60.00 = **$560.00** | $120.00 |
| Igual, cuota 1 vencida 5 días (ya corre el periodo 2) | Día 5 del periodo 2 | $500.00 + $60 + $60 = **$620.00** | $60.00 |

Con RFC-021 (pago mínimo), el capital que se difirió sigue en el capital pendiente. La fórmula no cambia.

### 3.2 Flujo (no custodio; reutiliza D14, D17 y D5)

1. **Ver el monto.** `sp_loanPayments statement` devuelve `payoffAmount` con la regla de §3.1, más su desglose: `payoffPrincipal`, `payoffInterest`, `payoffInterestWaived` y `payoffValidUntil`.
2. **Intent.** "Liquidar préstamo" crea un `paymentIntents` con `intentType = 'PAYOFF'` y `expectedAmountMXN = payoffAmount`. `expiresAt` es el último día del periodo en curso (`payoffValidUntil`, 23:59 en México), porque al día siguiente el monto cambia. El SP **vuelve a calcular el monto** en vez de confiar en el que manda la app.
3. **Transferencia.** El prestatario ve al beneficiario del snapshot (CLABE y titular) con la advertencia de titular (D17). Luego transfiere desde su banco.
4. **Declarar.** Envía la clave de rastreo y el comprobante (`transferEvidence.referenceType = 'PAYOFF'`; el agente valida como hoy). Si el intent venció, `declare` lo rechaza con "El monto para liquidar cambió. Vuelve a calcularlo." No hay intent nuevo automático.
5. **Confirmar (D5).** Sólo el prestamista confirma; si no, el caso se escala a soporte. Nada se da por pagado de forma automática.
6. **Al confirmar**, en una sola transacción:
   - `loanPayments` guarda el desglose en `principalAmount`, `interestAmount` e `interestWaivedAmount`.
   - Todas las cuotas no pagadas quedan `status = 'paid'`, `paidAt = ahora`. **Sus filas (`amount`, `principal`, `interest`) no se modifican**: siguen siendo el calendario del contrato. El interés que se dejó de cobrar consta en `loanPayments`.
   - `interest_free`: el interés posterior al plazo devengado hasta la declaración ya va en el monto y queda en `loanPayments.interestAmount`. No se crea una cuota de interés: `settle_loan_if_paid(payoff=True)` cierra el préstamo sin esperar esa facturación. Por eso, cuando hay interés devengándose, el monto solo vale el día en que se calcula.
   - `settle_loan_if_paid` pasa el préstamo a `paid_off`.
7. **Rechazo.** El intent vuelve a `OPEN`, como en los demás tipos. Si ya venció, se tiene que crear uno nuevo.

### 3.3 Reglas

- Sólo con el préstamo en `active`, sin otro `loanPayments` en `PENDING_CONFIRMATION` o `ESCALATED`, y sin un `PAYOFF` en `OPEN` o `DECLARED`.
- Mientras haya un `PAYOFF` declarado, el botón "Pagar" de la cuota queda desactivado, para no pagar dos veces.
- Sólo se liquida el total. Un abono parcial a capital es `PARTIAL` y queda fuera de este RFC.

## 4. Contrato

Cláusula nueva en el contrato (y una referencia en el pagaré):

> "El Acreditado puede pagar anticipadamente la totalidad del crédito en cualquier momento. Para ello paga el capital insoluto, los intereses de los periodos ya iniciados y, en su caso, los intereses vencidos. No se cobran intereses de periodos que no hayan iniciado ni comisión por pago anticipado. El pago se realiza por transferencia SPEI a la cuenta del Acreditante registrada para este crédito, y el crédito se tiene por liquidado cuando el Acreditante confirma la recepción."

Esta cláusula no está en los contratos que ya se firmaron. Aun así, esos préstamos también pueden liquidarse (Q1); el prestamista ve el interés que no se cobra antes de confirmar.

## 5. Datos (para la migración; aquí no hay DDL)

| Tabla | Cambio |
|---|---|
| `loanPayments` | `principalAmount`, `interestAmount`, `interestWaivedAmount DECIMAL(18,2) NULL` (sólo se llenan en `PAYOFF`) |
| `sp_loanPayments` | `statement`: `payoffAmount` con la regla de §3.1, más su desglose. `declare` y `confirm` para `PAYOFF`: vuelven a calcular el monto en el servidor, guardan el desglose y facturan el interés de RFC-019 |
| `sp_paymentIntents` | `create` para `PAYOFF`: `expectedAmountMXN` y `expiresAt` los pone el servidor |

Requisito previo: desplegar `loanPayments_table.sql` y `sp_loanPayments.sql` (y `sp_paymentIntents` si falta) en la BD **después de leer el banner `[appEnv]`**. Sólo hay una BD y tiene datos vivos.

## 6. App

- `LoanDetailPage.tsx`, tarjeta "Calendario de cuotas", vista del prestatario: el botón **"Liquidar préstamo"** va debajo de "Próximo pago". Abre una hoja con el desglose (capital, interés del periodo, "te ahorras $X de intereses futuros") y la fecha hasta la que vale el monto. Después muestra el beneficiario y la CLABE con la advertencia de titular, la clave de rastreo, el comprobante y "Ya transferí". Mientras está en curso, se ve el spinner y el botón queda desactivado (regla global 1).
- Prestamista: tarjeta "Confirma el pago para liquidar", con el monto, el comprobante y los botones "Sí, lo recibí" / "No lo he recibido".
- "Progreso de pago" muestra "Liquidado por anticipado" y el interés que se dejó de cobrar.

## 7. Pruebas mínimas

La tabla de §3.1 completa. Liquidar el día del desembolso. Liquidar el día de un vencimiento (el periodo siguiente todavía no empieza). Cuotas vencidas. `interest_free` antes y después del plazo, con interés posterior al plazo facturado y sin facturar. RFC-021 con capital diferido. Intent vencido antes de declarar. Doble declaración. Rechazo y nueva declaración. Confirmar dos veces (sin efectos dobles). `settle_loan_if_paid` cierra el préstamo. Las filas de `loanInstallments` no cambian.

## 8. Preguntas abiertas

- **Q1: Contratos ya firmados.** **Decidido 2026-11-29: se permite en todos los préstamos activos**, tengan o no la cláusula; el prestamista ve el desglose al confirmar. Propuesta original: liquidar sólo está disponible en préstamos cuyo contrato incluye la cláusula de §4. ¿O se permite en todos, avisando al prestamista al confirmar? La LTOSF obliga a aceptar pagos anticipados a entidades financieras; falta que Jurídico diga si aplica a un acreditante persona física.
- **Q2: Prorrateo.** Propuesta: el interés del periodo en curso se cobra completo, que es lo que se pidió ("capital + interés del mes"). La alternativa es prorratearlo por días (actual/365, como RFC-019), que es más justo si se liquida el día 1.
- **Q3: Moratorios.** La SÉPTIMA permite cobrar moratorios al doble de la tasa ordinaria, pero el sistema no los calcula hoy. Propuesta: no se suman en v1.
- **Q4: Quién ve el ahorro.** ¿El prestamista ve "interés que se deja de cobrar" antes de aceptar ofertas, y no sólo al confirmar?

## 9. Fuera de alcance

- El botón "Pagar" de cada cuota usa `/automated-payments/pay-spei` (billetera, sin confirmación del prestamista). Eso choca con el principio no custodio y con D5. Merece su propio RFC o una corrección.
- Abonos parciales a capital (`PARTIAL`).
