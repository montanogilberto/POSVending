# RFC-006: Collections Engine — fase 1: contacto al acreditado (llamada y WhatsApp)

> Estado: **DIRECCIÓN APROBADA** 2026-12-12, con los valores por defecto de §10 (Q1–Q6). **Producción no autorizada** hasta cerrar las compuertas G1–G4 de §8.
> Autor: GMO. Alcance: `LoanAgents_SmartLoans` (`voice/collections_bridge.py`, `loan_collections/`), `smartloans_backend` (módulo nuevo vía posgmo-factory, copiando el patrón de llamadas de aval y referencias) y la app GMO Prestamos (cola de revisión).
> Se discute contra `docs/p2p-direct-payments-architecture.md`. Es el RFC-006 del backlog §16 ("Collections Engine"), **reducido a contacto**: planes de pago, quitas y `LoanSettlement` (D20) quedan para un RFC posterior. Llamadas entrantes: fuera, RFC aparte.
> Antecedente: `LoanAgents_SmartLoans/docs/virtual-call-center-phase0.md`.
> Convive con `smartLoans/docs/gmo-recovery-v1-prd.md` (borrador): su §5.3 (comunicaciones de cobranza) y sus roles (§7) prevalecen; `collectionContacts` es la bitácora que ese PRD llama `recoveryCommunications` [REUSE].

## 1. Contexto (código al 2026-12-12, leído de los repos; la BD viva no se consultó)

**Ya existe en `LoanAgents_SmartLoans`, con pruebas, pero nadie lo usa en producción:**

- **Agente de voz de cobranza** (`agents/collections_voice`, prompt `collections_voice_v1.3`) en `/voice/collections-stream`. Twilio Media Streams ↔ Gemini Live.
  - Exige un token firmado por el backend con `purpose: "collections"`, `companyId`, `clientId`, `loanId`, `customerName`, `contactsToday` y `optedOut`. Sin `COLLECTIONS_CALL_SECRET` rechaza toda llamada.
  - La firma de Twilio se valida **solo si** `TWILIO_AUTH_TOKEN` está configurado. Sin él, el bridge solo lo avisa en el log y acepta la llamada (se corrige en §6).
  - Antes de decir una palabra lee el préstamo y se niega si no está vencido con datos verificados o si la hora no está permitida.
  - **Identidad**: la persona debe decir su nombre **y un apellido que al modelo nunca se le dio**. Solo entonces recibe el monto vencido y los días de atraso.
  - Solo puede **proponer** `PROMISE_TO_PAY` (monto ≤ vencido, fecha dentro de 7 días) o `REQUEST_HUMAN`. No escribe nada.
  - "Ya pagué" se detecta en código (`loan_collections/handoff.SAYS_PAID`) y va a una persona, sin promesa ni monto.
  - `ensure_outcome` agrega un `REQUEST_HUMAN` cuando la identidad se confirmó, o se intentó confirmar, y no hubo propuesta. Si contestó otra persona o un buzón y nunca se intentó, el `CallResult` queda **sin propuesta**.
  - El `CallResult` lleva en memoria la transcripción (`transcript`) y las propuestas en orden; cada `PROMISE_TO_PAY` trae `revision` y la vigente es la última (`agreement`). No trae `collectionContactId`, `agentId`, opt-out ni la situación que el agente dijo.
  - Hoy ese resultado **no se entrega a nadie** (`RESULT_HOOKS` vacío) y una negativa del bridge solo cierra el socket, sin aviso. Quien contestó escucha silencio y la llamada se corta.
  - El saludo de cobranza dice "esta llamada puede ser grabada", pero **no se graba**. La frase está en código (`collections_bridge.build_call_context`, campo `opening`), no en el prompt. Aval, referencias y la Secretaria no la dicen y tampoco graban.
  - No hay detección de contestadora: si contesta un buzón, el saludo (compañía y nombre del cliente) queda grabado en él.
  - El horario se revisa solo al empezar la llamada, que puede durar hasta 6 min (`MAX_CALL_S`).
- **Situación del préstamo calculada en código** (`loan_collections/situation.py`). Cualquier duda da `hold` **sin monto**: pago `PENDING_CONFIRMATION`/`ESCALATED`/`REJECTED`, `PARTIAL`/`PAYOFF` confirmado, estado desconocido o datos no disponibles.
- **Reglas de contacto** en `loan_collections/reminders.may_contact` (lunes a sábado, 08–20 Hermosillo, 1 al día, opt-out).
- **Recordatorios** con plantillas fijas para WhatsApp y SMS (T-3, T-1, día, vencido). `POST /collections/reminder-preview` no envía nada. `POST /collections/whatsapp` existe; nadie lo llama.
- **WhatsApp** (`modules/loan_collections.py`): detecta en código "no me escriban" (`_STOP`) y "número equivocado" (`_WRONG_NUMBER`) y los pasa a una persona; la voz no tiene esa detección. La identidad es solo el número de teléfono, las respuestas no pasan por `may_contact` y una promesa espera el "sí" del cliente (en voz no).

**En `smartloans_backend` (patrón ya construido para aval y referencias, a copiar):**

- `modules/customerReferences.py` / `customerGuarantors.py`: `place_call` llama a Twilio con `StatusCallback` firmado, guarda el Call SID (`call_placed`) y lo busca después (`by_call_sid`). La ruta valida `X-Twilio-Signature` con `RequestValidator`. `no-answer`/`busy`/`failed`/`canceled` mueven el contacto.
- `POST /credit-assessment/reference-call-result` (worker key): el `callSid` debe ser **la última llamada** de esa referencia, o 409 `INVALID_TRANSITION`.
- Interruptor por compañía `dbo.companyFeatures` (`reference_contact`) + clave de piloto por cliente. Horario `within_call_hours` (lunes a sábado, 08–20 Hermosillo).
- `clientContactPreferences` es **solo marketing**: su PRD dice que los mensajes transaccionales nunca se bloquean con ella. No sirve para el opt-out de cobranza.
- `clientFollowUps` lo lee `sp_creditScore`: no se toca.
- `security/worker_key.require_worker_key` acepta **una sola** clave y la compara con `!=` (no en tiempo constante).

## 2. Problema

1. Un acreditado con cuotas vencidas no recibe ningún aviso automático, aunque el agente y las plantillas ya existen.
2. Si se conectara hoy, lo que el acreditado dice ("pago el viernes", "ya pagué", "no me llamen") se perdería.
3. Contactar por una deuda tiene riesgo legal y de reputación: hora, frecuencia, terceros, opt-out y avisos. Hoy esas reglas viven solo en código de LoanAgents, sin aprobación.
4. Una promesa de pago **no es un pago**. Sin una regla escrita, una pantalla o un consumidor (Smart Score) puede tratarla como uno.

## 3. Propuesta

### 3.1 Principio

Un contacto de cobranza **solo produce información para una persona**. Nunca crea, confirma, rechaza ni cambia un `loanPayments`, un `paymentIntents`, una cuota ni el estado del préstamo. D1, D5 y la máquina de §8 de la arquitectura no cambian.

### 3.2 Agregado `CollectionContact`

Un registro por intento de contacto, con su resultado. Nombres, tipos y SPs finales los decide posgmo-factory contra el esquema vivo; esto describe el dominio.

| Campo | Notas |
|---|---|
| `collectionContactId`, `companyId`, `clientId`, `loanId` | `companyId` siempre (D9) |
| `channel` | `VOICE` (fase 1) \| `WHATSAPP` \| `SMS` |
| `trigger` | `MANUAL` (fase 1) \| `SCHEDULED` (fase 3) |
| `requestedByUserId` | quien pulsó "Llamar" |
| `contactDateLocal` | fecha en Hermosillo (UTC-7, sin horario de verano), calculada por el SP. Base del límite diario (§3.5) |
| `status` | §3.4 |
| `callSid` | único cuando no es nulo |
| `refusalReason` | por qué LoanAgents no habló (`outside_hours`, `situation_hold_payment_under_review`, …) |
| `noticeVersion` | versión del saludo/aviso aprobado que se dijo (§3.7) |
| `identityConfirmed`, `durationS`, `endedBy`, `agentId`, `promptVersion` | del `CallResult` |
| `overdueAmountSaid`, `daysLateSaid`, `situationAsOf` | lo que el agente dijo, para revisar. Nulos si la identidad no se confirmó: entonces no dijo ninguna cifra |
| `outcomeType` | `PROMISE_TO_PAY` \| `REQUEST_HUMAN` \| `NONE` |
| `promisedAmount`, `promisedDate` | solo con promesa: la **última revisión** de la llamada (`agreement`); las anteriores no se guardan. El SP los valida otra vez (> 0, ≤ `overdueAmountSaid`, fecha ≤ hoy + 7) |
| `humanReason` | texto corto del agente, sin datos sensibles |
| `optOutRequested` | detectado en la llamada (§3.6) |
| `reviewStatus` | `NOT_NEEDED` \| `OPEN` \| `ACKNOWLEDGED` \| `CLOSED` (§3.8) |
| `acknowledgedByUserId/At`, `closedByUserId/At`, `closeNote` | auditoría de la revisión |
| `createdAt`, `dialedAt`, `endedAt`, `resultReceivedAt` | UTC |

Si una llamada trae promesa **y** petición de persona, `outcomeType = REQUEST_HUMAN` y la promesa se guarda como dato para quien revise. Un contacto sin propuesta y terminado (`NO_ANSWER`, `NOT_PLACED`) queda `reviewStatus = NOT_NEEDED`.

Un `COMPLETED` con `outcomeType = NONE` solo ocurre cuando la identidad nunca se intentó confirmar (contestó otra persona o un buzón): no se dijo nada del préstamo y queda `NOT_NEEDED`, con `identityConfirmed = false`. Si la identidad se confirmó o se intentó, `ensure_outcome` garantiza al menos un `REQUEST_HUMAN`.

Más un registro por acreditado para la **suspensión de contacto** (`CollectionContactHold`, §3.6).

### 3.3 Flujo de la fase 1 (manual, voz)

1. En el detalle de un préstamo vencido, un usuario de GMO con el permiso de cobranza pulsa **"Llamar al acreditado"** (spinner y botón desactivado mientras espera).
2. El backend, en **una sola transacción del SP** (`reserve`):
   - comprueba el interruptor `companyFeatures 'collections_contact'` y, en el piloto, la clave por cliente;
   - comprueba el horario (`within_call_hours`) y que falten al menos 10 min para las 20:00 (última reserva 19:50): una llamada dura hasta 6 min;
   - comprueba que no hay suspensión activa (§3.6);
   - comprueba que el préstamo no tiene caso de recuperación en `HOLD`, `HANDED_OVER` o cerrado (Recovery §5.3). Mientras `loanRecoveryCase` no exista, esta regla no aplica; al construirse, entra en la misma transacción;
   - inserta el contacto en `REQUESTED` con `contactDateLocal`. El índice único de §3.5 hace que una segunda reserva del mismo día falle con `DUPLICATE` → 409 "Este acreditado ya fue contactado hoy".
3. Firma el token `purpose: "collections"` con `COLLECTIONS_CALL_SECRET`, que ahora incluye `collectionContactId`, `contactsToday = 0` (la reserva lo garantiza) y `optedOut = false` (ídem).
4. Pide a Twilio marcar al celular del acreditado en BD, con `StatusCallback` a `/collections/call-status`.
   - Twilio acepta → `DIALING` + `callSid` (`call_placed`).
   - Twilio rechaza (número inválido, error de API) → `NOT_PLACED`. **Libera el cupo del día**: nadie recibió nada.
5. LoanAgents vuelve a comprobar todo (token, firma de Twilio, hora, situación). Si se niega, **lo reporta** (paso 6) en vez de solo cerrar. Una negativa cuelga sin hablar: quien contestó escucha silencio. Se acepta en fase 1 porque el backend ya revisó lo mismo al reservar; G4 mide cuántas hay.
   - Si el token no es válido (firma, vencido), LoanAgents no tiene un contacto confiable al cual reportar: no reporta y el barrido de §3.4 lo pasa a revisión.
6. Al terminar, LoanAgents envía el resultado a `POST /collections/call-result` (§3.9). **Sin transcripción** (Q2).
7. El backend guarda el resultado y, si hay propuesta, `reviewStatus = OPEN` y avisa por push a los revisores (D7).

### 3.4 Ciclo de vida de la llamada

| Estado | Entra por | Cuenta para el límite diario |
|---|---|---|
| `REQUESTED` | reserva (paso 2) | sí |
| `NOT_PLACED` | Twilio rechazó la creación | **no** (sale del índice) |
| `DIALING` | Twilio aceptó; `callSid` guardado | sí |
| `NO_ANSWER` | StatusCallback `no-answer`, `busy` o `canceled` | sí |
| `FAILED` | StatusCallback `failed`, o barrido sin noticias (abajo) | sí |
| `REFUSED` | resultado de LoanAgents con `refusalReason` | sí (el teléfono sonó) |
| `COMPLETED` | resultado de LoanAgents con la conversación | sí |

Reglas:

- **El resultado de LoanAgents manda** sobre el StatusCallback `completed`: `completed` solo marca `endedAt`; el estado lo pone el resultado.
- Llegan en cualquier orden. Un evento que no aplica al estado actual (p. ej. `no-answer` después de `COMPLETED`, o un callback repetido) **se ignora y responde 200**; queda en el log con el Call SID, sin datos personales.
- `REQUESTED` sin `callSid` por más de 2 min (el proceso murió entre la reserva y Twilio) → `NOT_PLACED` por el barrido.
- **Barrido** (cron con worker key, cada 10 min): `DIALING` con más de 25 min (tope de llamada 6 min + margen) **sin resultado** → `FAILED`, `outcomeType = REQUEST_HUMAN`, `humanReason = "estado de la llamada desconocido"`, `reviewStatus = OPEN`. Así una llamada que sonó nunca queda sin revisión.
- `callSid` único: un resultado o callback solo se aplica al contacto con ese Call SID.

### 3.5 Límite diario atómico

- **Uno por acreditado por día, todos los canales**: índice único filtrado `(companyId, clientId, contactDateLocal) WHERE status <> 'NOT_PLACED'`. Dos empleados que pulsan a la vez: uno reserva, el otro recibe 409. Sin lecturas previas que puedan competir.
- Cuentan los intentos sin respuesta y las negativas de LoanAgents: el teléfono sonó.
- No cuenta `NOT_PLACED`.
- En fase 2, un WhatsApp de cobranza reserva el mismo cupo (mismo índice, `channel = WHATSAPP`).
- Zona horaria de referencia: `America/Hermosillo` (UTC-7 fijo). La calcula el SP, no la app.
- El backend es la autoridad. LoanAgents vuelve a comprobarlo con lo que trae el token y puede negarse.

### 3.6 Opt-out inmediato

- LoanAgents detecta en **código** "no me llamen / no me contacten / ya no me marquen", además de lo que proponga el agente. Se reusa lo que ya existe para WhatsApp: `_STOP` y `_WRONG_NUMBER` pasan de `modules/loan_collections.py` a `loan_collections/handoff.py`, junto a `SAYS_PAID`, y los usan voz y WhatsApp. Se amplía `_STOP` a verbos de llamada ("marquen", "hablen"). Un falso positivo solo pausa el contacto.
- El resultado trae `optOutRequested = true`. En la **misma transacción** que guarda el resultado, el backend crea una suspensión `ACTIVE` (`source = CALL`).
- Mientras haya una suspensión `ACTIVE` o `CONFIRMED`, **ningún contacto de cobranza automático** sale por ningún canal: la reserva (§3.3 paso 2) la rechaza. No hay ventana entre la llamada y la revisión.
- Una persona la revisa (§3.8): `CONFIRMED` (permanente) o `RELEASED` con nota (detección equivocada).
- No bloquea mensajes transaccionales (comprobantes, tickets de pago, avisos de la app) ni el contacto de una persona del equipo, sujeto a la revisión legal (G1).
- Es independiente de `clientContactPreferences` (marketing).

### 3.7 Aviso al inicio de la llamada

La fase 1 **no graba** (Q2). El saludo deja de decir que la llamada puede ser grabada:

> "Hola, le llamo de parte de {compañía}. Soy su asistente virtual. ¿Hablo con {nombre}?"

- El texto exacto lo aprueba legal (G1) y se versiona (`noticeVersion`, guardado en cada contacto, como en referencias).
- El saludo vive en código (`collections_bridge.build_call_context`, `opening`): el cambio es en ese archivo, y se prueba en vivo igual que un cambio de prompt.
- Si un día se graba, va en un RFC aparte con el aviso aprobado, la retención y quién puede escuchar.

**Buzón de voz.** Sin detección de contestadora, el saludo queda grabado en el buzón: es un recado con el nombre de la compañía y el del cliente. Dos opciones, a decidir en G1:

- (a) Twilio `MachineDetection=Enable`: si contesta una máquina, se cuelga sin hablar y el contacto queda `NO_ANSWER`. Agrega unos segundos de silencio al inicio de cada llamada.
- (b) Aceptarlo: el saludo no menciona el préstamo, pero sí que la compañía presta dinero.

Mientras G1 no decida, el piloto (G4) usa (a).

### 3.8 Revisión humana

| Tema | Regla |
|---|---|
| Quién | Admin o Manager de GMO (companyId 1008) **que no sea parte del préstamo** (rol `company_admin` de Recovery §7). Cola compartida; quien pulsa "Atender" queda como responsable (`acknowledgedByUserId`). LoanAgents actúa como `recovery_agent`: lee y propone, nunca revisa |
| Plazos | `REQUEST_HUMAN` y suspensiones nuevas: atender en **1 día hábil** (lunes a sábado). `PROMISE_TO_PAY`: revisar a más tardar el día siguiente a `promisedDate` |
| Escalamiento | Cron diario: lo vencido se avisa por push a los Admin de 1008, una vez al día, hasta que se atienda |
| Auditoría | `ACKNOWLEDGED` y `CLOSED` guardan usuario y hora; cerrar exige `closeNote`. El SP solo permite `OPEN → ACKNOWLEDGED → CLOSED`, con concurrencia optimista (`lockVersion`, como Recovery §7): dos personas no pueden cerrar el mismo caso a la vez |
| "Ya pagué" | Quien revisa **no** declara ni confirma el pago. Si ya existe una declaración, la sigue el flujo §8 (confirma el acreditante; si no, `ESCALATED` a soporte). Si no existe, guía al acreditado a declararla en la app. Lo anota en `closeNote` |
| Opt-out | Confirma o libera la suspensión, con nota |
| Lo que ve GMO | Todo el contacto, menos transcripción (no existe) |
| Lo que ve el acreditante | Fase 1: nada (no hay pantalla). Después: fecha, canal y estado; nunca `humanReason`, opt-out ni montos prometidos |

### 3.9 Endpoint de resultado y frontera de confianza

`POST /collections/call-result`, solo `X-Worker-Key` (`security/worker_key.py`), igual que `reference-call-result`.

- **Coherencia**: el cuerpo trae `collectionContactId`, `callSid`, `companyId`, `clientId` y `loanId`. El SP exige que coincidan **todos** con la reserva y que el `callSid` sea el que guardó el backend. Si no, 409 `INVALID_TRANSITION`, sin cambiar nada.
- **Idempotencia y repetición**: un resultado igual al ya guardado responde 200 `{"recorded": "already"}`. Uno distinto para el mismo contacto responde 409. Un resultado repetido o reenviado no puede hacer más que eso.
- **Alcance de un resultado falso**: solo puede agregar una revisión humana a una llamada que el backend realmente colocó. No toca dinero (§3.1).
- **Validación**: montos y fechas otra vez en el SP (§3.2). Texto libre con longitud máxima.
- **Campos que envía LoanAgents**: `collectionContactId`, `callSid`, `companyId`, `clientId`, `loanId`, `status` (`COMPLETED` o `REFUSED`), `refusalReason`, `identityConfirmed`, `durationS`, `endedBy`, `agentId`, `promptVersion`, `noticeVersion`, `optOutRequested`, la situación dicha (`overdueAmountSaid`, `daysLateSaid`, `situationAsOf`, nulos sin identidad), la promesa vigente (última `revision`) y el `REQUEST_HUMAN` con su motivo. **Nunca** `transcript` ni los argumentos de las herramientas.
- **Entrega**: LoanAgents reintenta 3 veces (2 s, 15 s, 60 s, como `reference_bridge.REPORT_RETRY_S`) ante error de red o 5xx; nunca ante 4xx. Si se agotan los reintentos, el barrido de §3.4 deja el contacto en revisión humana. El backend responde 2xx solo después de guardar (commit).
- **Clave**: en App Settings de Azure de los dos servicios, nunca en código. Hoy `require_worker_key` acepta una sola clave y la compara con `!=`. Este RFC lo cambia a `hmac.compare_digest` y acepta la clave actual y la anterior durante la rotación, sin corte. Rotar al menos una vez al año y siempre que se sospeche una fuga.
- **Logs**: ids, Call SID y estado. Nunca teléfono, nombre, token, clave ni texto de la llamada.
- Se descartó firmar el cuerpo con HMAC: la clave va por TLS, y la coincidencia con una reserva del backend más la idempotencia cubren la repetición. Se revisa en G3.

### 3.10 Lo que este RFC no hace

- No cambia montos, cuotas, intereses, fechas ni estados de pago.
- No crea planes, prórrogas, quitas ni descuentos (D20). Si se piden, es `REQUEST_HUMAN`.
- No toca `clientFollowUps` ni Smart Score (Q4).
- No contacta a avales ni referencias por cobranza.
- No agrega llamadas entrantes ni grabación.

### 3.11 Pendiente para la fase 2 (WhatsApp)

Hoy WhatsApp no cuida lo mismo que la voz (§1). Antes de encender la fase 2 se decide:

- **Identidad**: basta el número de teléfono en BD, o se pide algo más antes de dar montos.
- **Reglas de contacto en respuestas**: si una respuesta del acreditado fuera de horario se contesta, o espera al siguiente horario permitido.
- **Promesa**: WhatsApp pide "sí" antes de registrarla y la voz no. Se iguala, o se documenta la diferencia. En los dos casos el backend solo la guarda como `PROMISE_TO_PAY` para revisión (§3.1), nunca la ejecuta.

## 4. Impacto en el dominio

- Agregados nuevos `CollectionContact` y `CollectionContactHold`, fuera de Payments. Leen `Loan`, `LoanInstallment` y `LoanPayment`; no escriben en ellos.
- Eventos (D7): `CollectionContactCompleted`, `CollectionReviewOpened`, `CollectionReviewOverdue`, `CollectionContactHoldCreated`. Primer consumidor: push a revisores.
- La máquina de pagos y D5 no cambian.

## 5. Impacto en datos

- Dos tablas nuevas con sus SPs `@pjsonfile`, por posgmo-factory: `collectionContacts` y `collectionContactHolds`. Ninguna tabla de pagos o préstamos cambia.
- `sp_collectionContacts` acciones: `reserve`, `call_placed`, `not_placed`, `call_status`, `record_result`, `sweep`, `acknowledge`, `close`. Escritura con la rama `sp_duplicateKeyError` (2601/2627) del factory.
- Migración con su `_ROLLBACK.sql`, como las de referencias.

## 6. Cambios en LoanAgents (sin agente nuevo)

1. Token: exigir `collectionContactId`; incluirlo en el resultado.
2. Reportar negativas (`refusalReason`) en vez de solo cerrar el socket. Normalizar el motivo: hoy sale `situation_current_` (guion bajo de sobra cuando no hay `reason`).
3. Detección de opt-out en código (§3.6): mover `_STOP` y `_WRONG_NUMBER` a `handoff.py` y usarlos en voz → `optOutRequested`.
4. Saludo sin "puede ser grabada" + `noticeVersion` (§3.7), en `build_call_context`. 3 corridas en vivo, reportar tasa de acierto.
5. Hook de entrega con reintentos y solo los campos de §3.9 (sin `transcript`). Agregar al resultado `agentId` y la situación dicha.
6. **Firma de Twilio obligatoria**: sin `TWILIO_AUTH_TOKEN`, `/voice/collections-stream` rechaza toda llamada (hoy solo avisa en el log).
7. Corte a las 20:00: si la llamada sigue a esa hora, el agente resume, se despide y cuelga (como el aviso de `WRAP_UP_AFTER_S`).

## 7. Seguridad y privacidad

- Dos candados por llamada: firma de Twilio + token firmado por el backend. El token ya se exige; la firma de Twilio hoy solo se valida si `TWILIO_AUTH_TOKEN` existe, y este RFC la vuelve obligatoria (§6.6). StatusCallback con `RequestValidator`, como referencias.
- Worker key comparada en tiempo constante y con rotación sin corte (§3.9).
- El teléfono sale de BD, nunca del cliente HTTP.
- Endpoints de la app: `companyId` y actor del token, nunca del cuerpo; fila de otra empresa → 404. Solo Admin/Manager de 1008 que no sea parte del préstamo.
- Sin grabación ni transcripción en fase 1.

## 8. Compuertas de liberación y rollout

| Compuerta | Condición | Estado |
|---|---|---|
| G0 | Dirección aprobada (este RFC) | ✅ 2026-12-12 |
| G1 Legal | **LEG-010** (prácticas de cobranza, Recovery §11) ampliado a: horario y días, 1 contacto/día, trato a terceros, buzón de voz (§3.7), opt-out (§3.6) y su alcance, texto del aviso (§3.7), caller ID (Q6) | Pendiente |
| G2 Datos | El factory valida contra el esquema **vivo** (hoy `knowledge_sync` no se conecta a la BD y sus archivos no traen `loans` ni `loanPayments`). Migración revisada y ejecutada a mano con rollback, sin BD de DEV aislada: nada de DDL sin confirmar | **Parcial** 2026-12-12: `knowledge_sync` ya lee la BD viva (223 tablas; `loans`, `loanInstallments`, `loanPayments`, `companyFeatures` presentes; sin choque de nombres). Los PRDs se corrigieron con lo visto: el acreditado es `loans.clientId`, el acreditante sale de `loanContracts.lenderClientId`, `users.userId` sí es PK. Falta: corrida del factory y la migración |
| G3 Seguridad | Revisión de §3.9: rotación y comparación de la clave, pruebas de 409 (Call SID ajeno, contacto ajeno, resultado distinto), StatusCallback sin firma, y stream de cobranza sin `TWILIO_AUTH_TOKEN` o con firma mala → rechazado | Pendiente |
| G4 Piloto interno | Ver criterios abajo | Pendiente |
| G5 Primer préstamo real | Un préstamo vencido, con revisión el mismo día | Pendiente |

**Criterios de aceptación del piloto (G4)**, con llamadas a teléfonos del equipo:

- 10 llamadas completas: 100 % terminan en estado final en menos de 30 min; 100 % de las propuestas aparecen en la cola.
- 0 menciones del préstamo cuando contesta otra persona (3 pruebas).
- Dos "Llamar" simultáneos al mismo acreditado: una llamada, un 409.
- "No me llamen" → suspensión activa antes de colgar; la siguiente reserva se rechaza.
- Resultado perdido (LoanAgents apagado al colgar) → el barrido lo pasa a revisión.
- Callback repetido o fuera de orden → sin cambio de estado.
- Buzón de voz (3 pruebas): ningún saludo queda grabado, contacto `NO_ANSWER`.
- Reserva a las 19:51 → rechazada; llamada que sigue a las 20:00 → se despide y cuelga.
- Ningún resultado guardado trae transcripción.
- Negativas de LoanAgents: cuántas hubo y por qué.
- Peor tiempo de respuesta del agente en la llamada reportado.

**Rollback**: `companyFeatures 'collections_contact'` en off (y `COLLECTIONS_CALL_SECRET` sin valor si hace falta) corta toda llamada nueva al instante. Los datos se quedan; la cola sigue disponible.

| Fase | Qué | Interruptor |
|---|---|---|
| 1 | Llamada manual + resultado + cola de revisión | `collections_contact` + clave de piloto |
| 2 | WhatsApp: recordatorio vencido (plantilla aprobada por Meta) y respuestas a `/collections/whatsapp`, mismo cupo y suspensión | `COLLECTIONS_ENABLED` |
| 3 | Programado: cron que elige préstamos según §3.5–3.6 | flag propio |

## 9. Alternativas descartadas

- **Agentes que registran pago, evidencia o disputa**: rompe D5 y la regla de que los agentes solo proponen.
- **Estados de pago propios del call center**: segunda máquina junto a §8.
- **Guardar la promesa como `paymentIntents`**: un intent es una transferencia a punto de hacerse; una promesa es una frase.
- **Reusar `clientFollowUps`**: lo lee `sp_creditScore`; una llamada movería el score sin decisión.
- **Reusar `clientContactPreferences` para el opt-out**: es de marketing y por diseño no bloquea lo transaccional.
- **Contar contactos leyendo antes de insertar**: dos solicitudes simultáneas pasan las dos.
- **Opt-out solo después de la revisión humana**: deja una ventana para contactar a quien pidió que no.
- **Empezar con el cron**: sin historial ni revisión probada, el primer error se repite en todos los préstamos.
- **15 tablas de "call center"**: esquema antes de la necesidad; agentes y versiones ya viven en código.

## 10. Decisiones (aprobadas con el valor por defecto, 2026-12-12)

| # | Pregunta | Decisión |
|---|---|---|
| Q1 | Reglas de contacto (lunes a sábado 08–20 Hermosillo, 1 al día) | Sí, sujetas a G1 |
| Q2 | ¿Transcripción o grabación? | No en fase 1; solo resultado estructurado. Por eso el aviso cambia (§3.7) |
| Q3 | ¿Quién llama y revisa? | Solo Admin/Manager de GMO que no sea parte del préstamo (roles de Recovery §7); el acreditante, después, solo fecha/canal/estado (§3.8) |
| Q4 | ¿Afecta Smart Score? | No en este RFC; si algún día sí, RFC-004 como consumidor del evento |
| Q5 | ¿Voz antes del vencimiento? | No: solo WhatsApp/SMS |
| Q6 | Caller ID y nombre | Número de Twilio de SmartLoans; nombre de la compañía del token |

## Changelog

- 2026-12-11 — Borrador inicial.
- 2026-12-12 — Dirección aprobada con Q1–Q6 por defecto. Agregados tras revisión: opt-out inmediato (§3.6), ciclo de vida con StatusCallback y barrido (§3.4), límite diario atómico (§3.5), aviso sin grabación (§3.7), revisión humana con plazos y escalamiento (§3.8), frontera de confianza del resultado (§3.9), compuertas G0–G5 con criterios del piloto (§8). Patrón de llamada copiado de aval/referencias. Alineado con Recovery v1 (§5.3 caso de recuperación, §7 roles y `lockVersion`, LEG-010).
- 2026-12-12 — Revisión contra el código de LoanAgents y backend: la firma de Twilio hoy es opcional y pasa a obligatoria (§6.6, G3); no toda llamada deja propuesta (`NONE` → `NOT_NEEDED`, §3.2); buzón de voz (§3.7, G1); campos exactos del resultado, sin transcripción, con la última promesa (§3.9); opt-out reusa `_STOP`/`_WRONG_NUMBER` de WhatsApp (§3.6); el saludo vive en código y solo cobranza dice "puede ser grabada" (§3.7); worker key con `compare_digest` y rotación (§3.9); última reserva 19:50 y corte a las 20:00 (§3.3, §6.7); reintentos como referencias (2/15/60 s); pendientes de WhatsApp (§3.11).
