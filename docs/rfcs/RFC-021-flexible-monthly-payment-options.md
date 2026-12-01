# RFC-021 — Opciones de pago mensual (Mínimo · Mínimo + abono · Pago completo) en préstamos con tasa mensual fija

> Estado: **PROPUESTO** 2026-11-28 · sin código, sin DDL. Las decisiones de §9 están abiertas; los valores por defecto propuestos van marcados.
> Autor: GMO · Alcance: `smartloans_backend` (loanOffers, loanProposals, loans, loanInstallments, paymentIntents, loanPayments, automatedPayments, loanContractText) y la app GMO Prestamos (`src/pages/loans/P2PLendingPage.tsx`, pantalla "Pago del mes").
> Se discute contra `docs/p2p-direct-payments-architecture.md` (§16). Cambia cuánto debe el acreditado en cada fecha y cómo se aplica un pago confirmado: es dominio de pagos y necesita RFC.
> Depende de la tasa mensual fija (`rateBasis = 'monthly'`, migración `sql/migrations/2026-11-28_monthly_flat_rate.sql` del backend). Convive con RFC-019 (no aplica a `interest_free`) y RFC-020 (sólo frecuencia `monthly` en v1).
> Al aprobarse, enmienda el backlog §16 y el changelog (v1.8) de la arquitectura.

## 1. Contexto (código al 2026-11-28, leído de los repos; la BD viva no se consultó)

- Las ofertas, solicitudes y préstamos nuevos usan **tasa mensual fija** (`rateBasis = 'monthly'`): interés del mes = monto original × tasa, todos los meses; cuota = monto ÷ plazo + interés. `flat_schedule` (`modules/automatedPayments.py:268`) genera las filas y la última absorbe el centavo. $500 al 12 % mensual a 3 meses: $226.67, $226.67, $226.66 = $680.
- `schedule_rows` (`automatedPayments.py:284`) es la única fuente del calendario y de la tabla impresa en el contrato (`modules/loanContractText.py`, cláusula SEGUNDA). Lo que el contrato imprime y lo que `loanInstallments` guarda coinciden por construcción.
- `loanInstallments` guarda `amount`, `principal`, `interest`, `remainingBalance`, `status` y `paidAt` por cuota (`sp_loanInstallments`, en `sql/sp_walletAndPayments.sql`). **No guarda montos pagados parciales**: una cuota está pagada o no.
- La arquitectura ya prevé `paymentType ∈ {INSTALLMENT, PARTIAL, PAYOFF}` en `loanPayments` y `intentType` igual en `paymentIntents` (§3), y la pantalla 6.3 "Pago del mes" ya menciona "mínimo / liquidar". **No hay regla escrita** de qué es el mínimo ni de qué pasa con un pago parcial.
- `sp_loanPayments` y `sp_paymentIntents` **no están en el repo del backend** (`git grep` sólo encuentra las llamadas en `main.py` y `modules/loanPayments.py`). Viven sólo en la BD.
- `settle_loan_if_paid` (`modules/loanPayments.py`) cierra el préstamo cuando todas las cuotas están `paid`.
- El estimado de la solicitud en `P2PLendingPage.tsx:1941` todavía usa la fórmula anual (`tasa / 100 / 12 + 1 / plazo`). Con tasa mensual muestra un monto equivocado (ver §10).

## 2. Problema

1. La propuesta de UI muestra tres tarjetas bajo "Opciones de pago" ($500, 12 % mensual, 3 meses): **Mínimo $60**, **Mínimo + meses $110** y **Pago mensual completo $226.67**. El monto de en medio ($60 + $50) no se puede deducir de la pantalla: no hay regla.
2. No está definido qué pasa con el capital que el acreditado no paga: si el plazo crece, si el interés se calcula sobre el monto original o sobre el saldo, y cómo cambia `loanInstallments`.
3. Pagar menos que la cuota cambia lo que recibe el prestamista. Debe seguir siendo SPEI directo, con confirmación humana (D5) y sin que el sistema dé por pagado nada solo.
4. El contrato y el pagaré describen amortizaciones fijas. Hoy no permiten pagar menos.

## 3. Propuesta

### 3.1 Qué es, y quién lo decide

- Es un **término del préstamo**, no una preferencia del cliente: `flexiblePayment` (sí/no). El prestamista lo permite en su oferta, la solicitud lo pide y queda **congelado al nacer el préstamo**, como la frecuencia (RFC-020 §3.1) y la cuenta (D19).
- Sólo aplica cuando `rateBasis = 'monthly'`, `paymentPlan` es el estándar (no `interest_free`), la tasa es > 0 y la frecuencia es `monthly`.
- **Se elige cada mes, al pagar** (pantalla 6.3), no una vez al pedir. En el formulario de solicitud, las tres tarjetas son una **vista previa** de la primera cuota para que ambas partes vean qué aceptan. Ver Q1.

### 3.2 Las tres opciones de una cuota

Para la cuota `j` (no la última):

| Nombre | Código | Monto |
|---|---|---|
| Mínimo | `minimum` | `I` = interés del mes = `round(P × r / 100, 2)` |
| Mínimo + abono | `minimum_plus_abono` | `I + A_j` |
| Pago mensual completo | `full` | `I + K_j` |

- `P` = monto original. `r` = tasa mensual (%). `I` es el mismo todos los meses (tasa fija sobre el monto original, sin cambio respecto a hoy).
- `K_j` = **capital exigible de la cuota j** = capital programado de la cuota (`principal` del calendario) + capital diferido de cuotas anteriores (§3.3).
- **Regla del abono (respuesta al punto 1):**

  ```
  A_j = round(K_j × 30 / 100, 2)        (mitad hacia arriba, Decimal)
  ```

  Ejemplo: `K_1 = 166.67` → `A_1 = 50.00` → $60 + $50 = **$110**. Coincide con la pantalla. Como `A_j < K_j` siempre, la tarjeta del medio siempre está entre el mínimo y el completo, con cualquier plazo. Crece con el capital diferido, lo que empuja a ponerse al corriente. Alternativa: 10 % del monto original (también da $50 aquí, pero en plazos de 10 meses o más el abono rebasa el capital de la cuota y la tarjeta deja de tener sentido). Ver Q2.
- **La última cuota sólo tiene "Pago mensual completo"**, que incluye todo el capital pendiente. Las tarjetas de mínimo se ocultan.
- Etiqueta propuesta: "Mínimo + abono" en lugar de "Mínimo + meses" (Q8).

### 3.3 Qué pasa con el capital no pagado (respuesta al punto 2)

**Propuesta: el plazo no se extiende; el capital no pagado pasa a la cuota siguiente, sin interés adicional.**

- El interés de cada mes sigue siendo `P × r`, sobre el **monto original**, como ya dice el contrato. Ni sube ni baja según la opción elegida.
- El capital no pagado de la cuota `j` (`K_j − (pago − I)`) se **suma al capital exigible de la cuota `j+1`**. La última cuota cobra todo lo que quede.
- **Invariante: el total pagado y el interés total no dependen de las opciones elegidas.** Siempre `Σ pagos = P + n × I` (en el ejemplo, $680). Elegir el mínimo mueve capital hacia adelante; no cuesta más ni menos.
- Como el plazo y el total no cambian, **no es una reestructura** (RFC-020 §9 reserva eso para RFC-006/D20).

Ejemplo verificado ($500, 12 % mensual, 3 meses; `I = $60`):

| Elección mes 1 → mes 2 | Mes 1 | Mes 2 (mín / +abono / completo) | Mes 2 pagado | Mes 3 | Total |
|---|---|---|---|---|---|
| Completo → completo | $226.67 | $60 / $110 / $226.67 | $226.67 | $226.66 | $680.00 |
| Mínimo → completo | $60.00 | $60 / $160 / $393.34 | $393.34 | $226.66 | $680.00 |
| Mínimo → mínimo | $60.00 | $60 / $160 / $393.34 | $60.00 | **$560.00** | $680.00 |
| +abono → +abono | $110.00 | $60 / $145 / $343.34 | $145.00 | $425.00 | $680.00 |
| +abono → completo | $110.00 | $60 / $145 / $343.34 | $343.34 | $226.66 | $680.00 |

El costo de no extender el plazo es la **cuota final abultada** ($560 en la tercera fila). La pantalla lo avisa antes de confirmar la elección: "Si pagas el mínimo, tu último pago será de $560.00".

**Si la cuota final no se paga** a su fecha, aplican las reglas de mora que ya existen (atraso derivado en `with_lateness`, cláusula SÉPTIMA). Este RFC no crea mora nueva.

**Alternativa evaluada (Q3): extender el plazo.** Cada mes de capital diferido agrega un mes al final; en esos meses extra el interés se calcularía sobre el **saldo insoluto** (`r × saldo`), porque el interés fijo pactado (`n × I`) ya se cobró completo. Ejemplo: mínimo en el mes 1 y completo después → mes 4 = $166.67 + $20.00 = $186.67; total $700. Se descarta para v1: cambia plazo y total del contrato firmado (reestructura), y requiere fijar un tope de meses extra.

**Descartado sin opción**: extender el plazo cobrando `P × r` en los meses extra. Cobraría interés sobre capital ya devuelto, sin fin si se paga siempre el mínimo; riesgo claro de usura.

### 3.4 Pagos que no coinciden con una opción

La aplicación usa el **monto que el prestamista confirma** (el de `transferEvidence`), no la etiqueta elegida:

- Confirmado ≥ completo: cuota pagada. El excedente se aplica a capital de la cuota siguiente (reduce `K_{j+1}`). No es un `PAYOFF` salvo que cubra todo el saldo.
- Mínimo ≤ confirmado < completo: cuota cerrada (`paid`) con capital diferido = completo − confirmado.
- Confirmado < mínimo: se aplica a interés; la cuota **sigue abierta** por la diferencia y entra en atraso al pasar su fecha, como hoy.
- Prelación: primero interés, luego capital (Código de Comercio art. 364, a confirmar con Jurídico en Q7).
- Las opciones reducidas sólo valen si la declaración (`declaredAt`, hora de México) es **a más tardar en la fecha de vencimiento**. Una cuota ya atrasada se debe completa (Q5).

### 3.5 Cómo cambia `loanInstallments`

- **Las filas del contrato no se modifican.** `amount`, `principal` e `interest` siguen siendo las del calendario firmado.
- Tabla nueva, append-only (espíritu D16), **`installmentDeferrals`**: cada fila mueve capital de una cuota a la siguiente y apunta al pago que la causó.
- `loanInstallments` agrega `amountPaid`, `principalPaid` e `interestPaid` (lo confirmado) y `paymentOption` (lo elegido).
- El capital exigible se **deriva al leer**: `K_j = principal_j + Σ diferido hacia j − Σ excedentes aplicados a j`. Igual que el atraso hoy: se calcula, no se guarda como estado.
- `remainingBalance` queda como el saldo **programado**. El saldo real lo calcula la lectura del estado de cuenta (`sp_loanStatement`).
- `settle_loan_if_paid` no cambia de regla: cierra cuando todas las cuotas están pagadas. Como la última cubre todo el capital, la regla sigue siendo correcta.

### 3.6 Una sola función de cálculo

`payment_options(json_file) -> dict` pura (sin BD) en `automatedPayments.py`, junto a `flat_schedule`. Recibe la cuota y sus diferidos; devuelve las tres opciones, el aviso de la cuota final y si cada tarjeta está disponible. La usan:

- `POST /loans/payment-options` `{loanId}` → opciones de la próxima cuota abierta (sólo el acreditado del préstamo).
- La vista previa de la solicitud: la extiende `preview-schedule` (RFC-020 §3.5) con las opciones de la primera cuota.
- `sp_paymentIntents.create`, que fija `expectedAmountMXN` con el monto calculado en el servidor.

La app **no recalcula montos**; muestra lo que devuelve el backend, con indicador de carga mientras llega (regla global §1). Sin datos todavía, no muestra $0.

### 3.7 UI (es-MX)

**Formulario de solicitud** (`P2PLendingPage.tsx`), sólo si la oferta permite pago flexible:

> **Opciones de pago** · *Vista previa de tu primer mes. Cada mes eliges cuánto pagar.*
>
> - **Mínimo — $60.00** · Sólo el interés del mes. Tu capital pasa al siguiente pago.
> - **Mínimo + abono — $110.00** · Interés más un abono de $50.00 a tu capital.
> - **Pago mensual completo — $226.67** · Vas al día con tu calendario.
>
> *El total de tu préstamo es $680.00 con cualquier opción. El último pago siempre incluye todo el capital pendiente.*

**Pago del mes** (6.3): las mismas tarjetas con los montos de esa cuota, el aviso "Si pagas el mínimo, tu último pago será de $X", y después el flujo de siempre: CLABE del snapshot, verificación de titular (D17), [Ya pagué], evidencia.

**Confirmación del prestamista** (6.4): "Tu acreditado eligió **Mínimo ($60.00)**. Si confirmas que recibiste este monto, $166.67 de capital pasan a su siguiente pago." Botones de siempre: confirmar o "no llegó".

## 4. Encaje no custodio (respuesta al punto 3)

- **D1 sin cambio**: el acreditado transfiere por SPEI directo a la CLABE del snapshot del prestamista. SmartLoans sólo calcula montos y registra.
- **D14**: cada pago nace de un `paymentIntent`: `intentType = PARTIAL` para mínimo y mínimo + abono, `INSTALLMENT` para completo, con `paymentOption` y `expectedAmountMXN` calculados en el servidor. El cliente nunca envía el monto esperado.
- **D5, regla de oro**: el diferimiento de capital se aplica **sólo** cuando el pago pasa a `CONFIRMED` por el prestamista, o por soporte al resolver un escalado. Nunca al declarar, nunca por un job. En la **misma transacción** del `confirm`: estado del pago, fila de `paymentHistory`, montos pagados de la cuota y fila(s) de `installmentDeferrals`.
- **Elegir no es confirmar**: el acreditado elige; el prestamista no puede rechazar la opción (está en el contrato), sólo declarar que el dinero no llegó. Rechazo, escalado y disputa siguen la máquina de §8 sin cambios.
- **Escalado**: un pago parcial sin confirmar escala igual que uno completo (`escalate_due_loan_payments`). Mientras está `PENDING_CONFIRMATION`, la cuota siguiente muestra opciones estimadas con la etiqueta "pendiente de confirmar".
- **Eventos (D7)**: `PaymentConfirmed` lleva `paymentOption`; evento nuevo `InstallmentPrincipalDeferred` (consumidores: Notifications, Risk Engine, Audit). Push al acreditado: "Tu pago de $60.00 fue confirmado. Tu siguiente pago completo es de $393.34."
- **Cobro automático con tarjeta heredado**: excluye préstamos con `flexiblePayment`, igual que RFC-020 excluye los no mensuales.

## 5. Contrato y pagaré (respuesta al punto 4)

**Contrato, SEGUNDA** (`loanContractText.py`), sólo cuando `flexiblePayment = 1`, después de la tabla de amortizaciones. Redacción propuesta para Jurídico:

> "En cada amortización, salvo la última, el Acreditado puede pagar únicamente el interés del mes (pago mínimo) o el interés más un abono a capital de al menos el 30 % del capital exigible en esa amortización. El capital que no pague se suma al capital de la amortización siguiente, sin generar interés adicional, y la última amortización comprende todo el capital pendiente. Elegir un pago menor no cambia el plazo, el interés total ni el total de las amortizaciones pactadas. Para aplicar un pago menor, el Acreditado debe realizarlo a más tardar en la fecha de vencimiento de la amortización. Un pago menor que el interés del mes no cubre la amortización. Los pagos se aplican primero a interés y después a capital."

**Contrato, SÉPTIMA**: se aclara que pagar el mínimo a tiempo **no es mora**; la mora empieza cuando no se cubre el mínimo a su fecha o la última amortización completa.

**Contrato, TERCERA**: sin cambio (ya dice SPEI directo, evidencia y confirmación de quien recibe).

**Pagaré**: el monto total no cambia. Si el pagaré lista vencimientos sucesivos por monto, el de cada vencimiento ya no es fijo: Jurídico decide si basta "en las fechas y montos que resulten de la cláusula SEGUNDA del contrato" o si conviene un pagaré único por el total con vencimiento en la última fecha (Q7).

**Oferta del prestamista**: texto al activar la opción: "Permito que el acreditado pague sólo el interés algún mes. El capital que no pague se suma a su siguiente pago y el total del préstamo no cambia."

- Sube `CONTRACT_VERSION`. Préstamos ya firmados no cambian: `flexiblePayment = 0`.

## 6. Impacto en el dominio y en datos

**Dominio**: `Loan` gana `flexiblePayment` inmutable (`sp_loans` acción 2 no lo acepta). `PaymentSchedule` gana diferimientos derivados. Sin estados nuevos. Un evento nuevo (§4).

Migración idempotente (+ `_ROLLBACK.sql`). **Antes**, comparar con el esquema vivo (`sys.tables`/`sys.columns`): no hay migration runner y `paymentIntents`/`loanPayments` no están en el repo.

| Tabla | Cambio |
|---|---|
| `loanOffers` | `allowsFlexiblePayment BIT NOT NULL DEFAULT 0` |
| `loanProposals` | `flexiblePayment BIT NOT NULL DEFAULT 0` |
| `loans` | `flexiblePayment BIT NOT NULL DEFAULT 0`; CHECK `flexiblePayment = 0 OR rateBasis = 'monthly'` |
| `loanInstallments` | `amountPaid`, `principalPaid`, `interestPaid DECIMAL(18,2) NOT NULL DEFAULT 0`; `paymentOption NVARCHAR(20) NULL` |
| `paymentIntents` | `paymentOption NVARCHAR(20) NULL` (`minimum` \| `minimum_plus_abono` \| `full`) |
| `installmentDeferrals` (nueva) | `deferralId`, `companyId`, `loanId`, `fromInstallmentId`, `toInstallmentId`, `principalMXN` (≠ 0; negativo = excedente aplicado), `paymentId`, `created_At`. Sólo INSERT; la app no tiene permiso de UPDATE/DELETE (§11 arquitectura) |

- **Sin backfill**: préstamos existentes quedan con `flexiblePayment = 0` y se comportan como hoy.
- SPs: `sp_loanOffers`, `sp_loanProposals`, `sp_loans`, `sp_loanInstallments` (lecturas con pagado y diferidos), `sp_paymentIntents.create`, `sp_loanPayments.confirm` y `resolve_escalation`, `sp_loanStatement`.
- **Requisito previo**: pasar `sp_loanPayments` y `sp_paymentIntents` de la BD al repo antes de cambiarlos.
- Código: extensión de módulos existentes, como RFC-019/020. Ver Q9 (PRD).

## 7. Seguridad

- Montos calculados siempre en el servidor; `payment-options` y `intents` validan que quien llama sea el acreditado del préstamo.
- El prestamista ve la opción elegida y el monto; no ve nada nuevo del acreditado.
- Ningún monto ni dato del préstamo en URLs o logs.
- El `confirm` valida que el intent pertenece a la cuota abierta, para que un intent viejo no difiera capital dos veces (idempotencia por `paymentId` en `installmentDeferrals`).

## 8. Rollout

1. Decidir Q1–Q9; Jurídico aprueba §5 (Q7 bloquea PROD).
2. Pasar `sp_loanPayments`/`sp_paymentIntents` al repo. Corregir el estimado de `P2PLendingPage.tsx:1941` (§10).
3. Migración + SPs en DEV; backend con `payment_options`, `payment-options`, confirm transaccional. Flag `FLEXIBLE_PAYMENT_ENABLED=false`: el backend rechaza `flexiblePayment = 1`.
4. App: interruptor en la oferta, tarjetas en la solicitud, tarjetas en "Pago del mes", texto en la confirmación del prestamista, detalle del préstamo con capital diferido.
5. DEV de punta a punta: las cinco filas de §3.3, un pago menor al mínimo, un excedente, un escalado resuelto por soporte, un rechazo.
6. QA → PROD por PR: BD, backend, app. Encender por empresa piloto (1008).

**Rollback**: apagar el flag. Préstamos ya creados con `flexiblePayment = 1` conservan sus diferimientos; el código que los lee no se revierte.

**Pruebas mínimas**: tabla de §3.3; `Σ pagos = P + n × I` en toda combinación; plazo 1 (sólo completo); plazo 36; última cuota sin tarjetas de mínimo; pago < mínimo; excedente; doble confirmación (sin doble diferimiento); declaración después del vencimiento; préstamo `annual` sin cambios; `interest_free` excluido.

## 9. Preguntas abiertas para el usuario

- **Q1 — ¿Cuándo se elige?** Propuesta: cada mes al pagar; las tarjetas del formulario son vista previa. ¿O se elige una vez al pedir (p. ej., "sólo interés" todo el plazo y capital al final)?
- **Q2 — Regla del abono.** Propuesta: 30 % del capital exigible de la cuota. Alternativas: 10 % del monto original, o un monto fijo. Las tres dan $50 en el ejemplo; ¿cuál era la intención del diseño?
- **Q3 — Capital no pagado.** Propuesta: pasa a la cuota siguiente, plazo y total sin cambio, cuota final abultada. ¿O extender el plazo con interés sobre saldo insoluto en los meses extra (cuesta más y es reestructura)?
- **Q4 — ¿El prestamista debe aceptarlo en su oferta?** Propuesta: sí (`allowsFlexiblePayment`), porque cambia cuándo recibe su dinero. ¿O todo préstamo con tasa mensual lo permite?
- **Q5 — Límites.** Propuesta: sin tope de mínimos seguidos (la cuota final ya limita), última cuota sólo completa, opciones reducidas sólo hasta la fecha de vencimiento. ¿Tope de mínimos seguidos? ¿Permitir el mínimo en una cuota atrasada?
- **Q6 — Puntualidad y Smart Score.** ¿Pagar el mínimo a tiempo cuenta como pago puntual para recompensas y Risk Engine? Propuesta: puntual para recompensas; el Risk Engine recibe la opción como señal aparte.
- **Q7 — Jurídico.** Redacción de §5; pagaré con vencimientos sucesivos vs. único; prelación interés→capital; revisión de la tasa mensual fija frente al criterio de usura (no lo crea este RFC, pero el mínimo la vuelve más visible).
- **Q8 — Etiqueta.** ¿"Mínimo + abono" en lugar de "Mínimo + meses"?
- **Q9 — PRD.** ¿Extensión sin PRD (precedente RFC-014/019/020) o pasa por posgmo-factory? La tabla nueva `installmentDeferrals` inclina hacia PRD.

## 10. Alternativas descartadas y hallazgos

- **Recalcular las cuotas restantes** (repartir el capital no pagado entre las que quedan): cambia los montos de varias cuotas del contrato y se vuelve difícil de explicar. Pasarlo sólo a la siguiente es más simple y la siguiente vuelve a ofrecer las tres opciones.
- **Interés sobre el monto original en meses extra**: §3.3.
- **Modificar las filas firmadas de `loanInstallments`**: rompe la coincidencia con el contrato; se usa `installmentDeferrals`.
- **Calcular las opciones en la app**: dos fórmulas que divergen. Ya pasa: **`P2PLendingPage.tsx:1941` estima la cuota con la fórmula anual** aunque la tasa sea mensual ($500, 12 %, 3 meses muestra $171.67 en vez de $226.67). Corregirlo no depende de este RFC.
- **Mínimo en préstamos `annual` (francesa)**: fuera de alcance; esos préstamos ya no se crean.
- **Frecuencias no mensuales (RFC-020)**: fuera de v1.
