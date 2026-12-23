# RFC-018 — Verificación real de CLABE por micro-depósito SPEI (STP)

> Estado: **APROBADO** §1–12 (2026-12-08, en espera del contrato STP) · §13 modo interino: **APROBADO** (2026-12-08), implementado en `development`
> Fecha: 2026-11-20 · Autor: GMO
> Alcance: app GMO Prestamos (`smartloans/`), `smartloans_backend` (`modules/bankAccounts.py`, `modules/stpProvider.py`, SQL nuevo).
> Completa el eslabón "micro-depósito" de D11 (RFC-001 §6) que RFC-017 hace obligatorio para que una CLABE sea `PRIMARY`. Agrega **D21** y, en §13, **D22**.

## 1. Contexto (código al 2026-11-20)
- `POST /bank-account/link` valida dígito de control + banco ABM y guarda un código aleatorio de 1–99 centavos en `bankAccounts.verificationCents`. **No envía ningún depósito**: en el lugar del envío sólo hay un comentario.
- `stpProvider.send_spei` en modo MOCK (sin `STP_EMPRESA`/`STP_PRIVATE_KEY`) inventa una clave de rastreo; con credenciales responde "Cliente STP real no implementado".
- `POST /bank-account/verify` compara los centavos que escribe el usuario contra `verificationCents`, **sin límite de intentos**.
- Desde el 2026-11-20 la app ya no dice "Enviamos un micro-depósito" si `microDepositSent` es falso, y en MOCK muestra el código de prueba (también tras recargar) con un botón "Reenviar código".

Síntoma reportado: usuarios con Santander y Banorte nunca reciben el depósito. El síntoma es esperado, porque nada lo envía.

## 2. Problema
1. **No hay verificación real.** Hoy "verificada" sólo significa que alguien escribió el número guardado en la BD. Nada prueba que la CLABE exista ni que sea del usuario.
2. **El código se puede adivinar.** Con 99 valores posibles y sin límite de intentos, cualquiera verifica cualquier CLABE en ≤ 99 llamadas.
3. **No se puede reenviar.** `sp_bankAccounts` acción 2 no permite cambiar `verificationCents`, así que el código es el mismo para siempre.
4. **No sabemos si el depósito llegó.** No hay registro del envío, de su estado (liquidado o devuelto) ni de su clave de rastreo.

## 3. Propuesta

### 3.1 Decisión D21 — El micro-depósito sale de fondos propios de GMO, nunca de clientes
GMO Prestamos envía entre $0.01 y $0.99 MXN **de su propia cuenta STP (gasto operativo)** a la CLABE que se está verificando. No es dinero del crédito ni de ningún cliente, no se acredita a ninguna billetera o ledger, y el cliente no lo devuelve. D1 (sin custodia) no cambia: la plataforma sigue sin recibir, retener ni mover dinero de clientes. Ese dinero sólo se *envía* y queda en la cuenta del cliente.

> La cuenta STP es **sólo de dispersión para verificación**. No recibe SPEI de clientes ni se usa para fondeos o cuotas. Si en el futuro se quiere otro uso, requiere RFC propio.

### 3.2 Flujo
```
Vincular CLABE ──► INSERT bankAccounts (PENDING_VERIFICATION, isVerified=0)
                └► INSERT bankAccountVerifications (cents aleatorio, status=PENDING)
                └► STP registraOrden (monto = cents/100, concepto "GMO VERIFICACION")
                      ├─ OK  → status=SENT, claveRastreo, stpOrderId
                      └─ error → status=FAILED (la app ofrece "Reintentar")
STP webhook cambioEstado ──► LIQUIDADA → status=SETTLED  (la app: "Revisa tu estado de cuenta")
                            DEVUELTA  → status=RETURNED (la app: "La CLABE no existe o está cerrada")
Usuario escribe centavos ──► /bank-account/verify
      ├─ coincide y status ∈ {SENT, SETTLED} → isVerified=1 (RFC-017 paso 2)
      └─ no coincide → attempts+1; al llegar a MAX_ATTEMPTS → status=LOCKED
Reenviar ──► sólo si cooldown cumplido; cierra la verificación activa (SUPERSEDED)
             y abre una nueva con centavos nuevos + nuevo SPEI
```

- **No se exige `SETTLED` para verificar.** Si el usuario ya ve el abono en su banco, puede escribir los centavos aunque el webhook no haya llegado, porque saber el monto exacto ya es la prueba. Sí se rechaza si el estado es `RETURNED`, `FAILED` o `LOCKED`.
- **Sin confirmación automática:** el sistema nunca marca una CLABE como verificada por sí solo. Siempre la verifica el usuario escribiendo los centavos (alineado con D5).

### 3.3 Controles de abuso y costo
Cada SPEI cuesta una comisión de STP, así que vincular CLABEs no puede ser gratis para un atacante.

| Control | Valor inicial (configurable por env) |
|---|---|
| Intentos de centavos por depósito | `MICRODEPOSIT_MAX_ATTEMPTS = 3` → `LOCKED` |
| Reenvíos | 1 cada `MICRODEPOSIT_RESEND_COOLDOWN_H = 24` h |
| Depósitos por cliente | `MICRODEPOSIT_MAX_PER_CLIENT_30D = 3` |
| Rate limit en `/bank-account/link`, `/verify`, `/resend` | `Depends(rate_limit(...))` (`security/rate_limit.py`) |
| Requisito previo | Identidad verificada (RFC-015) antes de enviar el depósito |
| Duplicados | La CLABE ya vinculada por otro cliente no dispara depósito (regla D11 de no duplicada) |

Un `LOCKED` sólo se desbloquea con un reenvío (que respeta el cooldown) o por soporte.

### 3.4 Titular (D17)
STP no valida el nombre del beneficiario en la dispersión. El depósito prueba que el usuario **tiene acceso** a la cuenta, no que sea el titular. `holderName` se sigue comparando contra el KYC (RFC-015) y se sigue mostrando a la contraparte antes de cada SPEI. Este RFC no cambia eso.

## 4. Impacto en dominio
- Un estado nuevo por verificación (`PENDING | SENT | SETTLED | RETURNED | FAILED | LOCKED | VERIFIED | SUPERSEDED`), separado del ciclo de vida de la cuenta (`PENDING_VERIFICATION → PRIMARY → ARCHIVED`, D18), que no cambia.
- El gasto en micro-depósitos es un costo operativo de GMO. No toca `walletTransactions` ni `transfers` (que son registros de dinero de clientes).

## 5. Impacto en datos
**Tabla nueva `bankAccountVerifications`.** Va por el pipeline posgmo-factory (PRD → SP con `@pjsonfile`) y se agrega a `Database/structure_database.csv`:

| Columna | Tipo | Nota |
|---|---|---|
| verificationId | INT IDENTITY PK | |
| companyId, clientId, bankAccountId | INT NOT NULL | FK lógica a `bankAccounts` |
| amountCents | INT NOT NULL | 1–99. Nunca se devuelve al cliente en modo real |
| status | NVARCHAR(20) NOT NULL | ver §4 |
| attempts | INT NOT NULL DEFAULT 0 | |
| provider | NVARCHAR(20) NOT NULL | `stp` \| `mock` |
| stpOrderId | NVARCHAR(50) NULL | id que devuelve registraOrden |
| claveRastreo | NVARCHAR(30) NULL | |
| providerError | NVARCHAR(255) NULL | causa de FAILED/RETURNED |
| sentAt, settledAt, verifiedAt | DATETIME2 NULL | |
| created_At | DATETIME2 NOT NULL DEFAULT GETUTCDATE() | |

- Índice: `(bankAccountId, status)`. Índice único filtrado: una sola verificación activa (`status IN ('PENDING','SENT','SETTLED')`) por `bankAccountId`.
- `sp_bankAccountVerifications`: acciones `create`, `mark_sent`, `mark_status` (webhook), `attempt` (compara y cuenta en la misma transacción), `resend`, `list`.
- `bankAccounts.verificationCents` queda **en desuso** para cuentas nuevas. Las pendientes heredadas se migran con un reenvío (no hay backfill).
- `sp_bankAccounts_all` proyecta el estado de la verificación activa para que la app no necesite otra llamada.

## 6. Backend
1. `stpProvider._send_real`: arma la orden de pago, firma la *cadena original* con `STP_PRIVATE_KEY` (RSA-SHA256, base64) y llama a `ordenPago/registra`. **Los campos, el orden de la cadena y los códigos de respuesta se confirman contra la documentación de STP al firmar contrato.** Evaluar la librería abierta `stpmex` (cuenca-mx) en lugar de escribir la firma a mano.
2. `link_bank_account`: después del INSERT, crear la verificación y llamar `send_spei`. `microDepositSent = status ∈ {SENT, SETTLED}`.
3. `POST /bank-account/resend` (nuevo) y `/bank-account/verify` sobre `bankAccountVerifications`.
4. `POST /stp/webhook/cambio-estado` (nuevo): STP no firma sus webhooks, así que se protege con **allowlist de IPs de STP** + validación de que `stpOrderId` exista y esté en un estado compatible. Es idempotente.
5. Rutas nuevas vía posgmo-factory, con `docs_description/*.txt` e `include_router` en `main.py`.
6. El modo MOCK se conserva igual (`provider='mock'`, `mockVerificationCents` sólo si `is_mock()`).

## 7. Frontend (`BankAccountLink.tsx`)
Textos por estado (es-MX):
- `SENT`: "Enviamos un depósito de centavos a tu cuenta {banco ····1234}. Puede tardar unos minutos en aparecer."
- `SETTLED`: "El depósito ya llegó a tu cuenta. Revisa tu estado de cuenta y escribe los centavos."
- `RETURNED`: "Tu banco rechazó el depósito: la CLABE no existe o está cerrada. Revisa el número y vuelve a vincularla."
- `FAILED`: "No pudimos enviar el depósito. Intenta de nuevo." + botón Reintentar.
- `LOCKED`: "Demasiados intentos. Puedes pedir un nuevo depósito {en X h}."
- "Reenviar código" → "Enviar un nuevo depósito", deshabilitado con cuenta regresiva durante el cooldown.
- Intentos restantes visibles tras un error ("Te quedan 2 intentos").

## 8. Seguridad
- La CLABE completa sólo viaja a STP. En logs, sólo los últimos 4 dígitos.
- `STP_PRIVATE_KEY` sólo como App Setting / Key Vault, **nunca** en el repo (`smartloans_backend` es público).
- En modo real, `amountCents` nunca sale en ninguna respuesta. Esto ya se cumple: `mockVerificationCents` sólo se agrega si `is_mock()`.

## 9. Rollout
0. **Prerrequisitos de negocio (GMO):** contrato STP, cuenta de dispersión fondeada (p. ej. $1,000 MXN ≈ cientos de verificaciones más comisiones), llaves de **sandbox** y de producción, IPs de webhook de STP.
1. Fix inmediato, independiente de STP: límite de intentos en `/bank-account/verify` (cierra el riesgo de adivinar el código desde hoy).
2. PRD + SQL de `bankAccountVerifications` en DEV.
3. `_send_real` + webhook contra el **sandbox de STP** en DEV/QA, con `STP_*` sólo en esos entornos.
4. Prueba real en QA con 2–3 CLABEs propias (Santander, Banorte, una fintech): llega el depósito, entra el webhook, se verifica, y una CLABE inválida regresa como `RETURNED`.
5. PROD: llaves de producción, monitoreo del saldo de la cuenta STP (alerta bajo umbral), reenvío para los pendientes heredados.

## 10. Rollback
Quitar `STP_EMPRESA`/`STP_PRIVATE_KEY` del entorno: `is_mock()` vuelve a ser verdadero y el flujo regresa al modo de prueba sin desplegar código. La tabla nueva queda sin uso (no se borra).

## 11. Alternativas descartadas
- **Stripe** (payouts / Connect): sólo puede pagar a una CLABE ajena si esa persona es cuenta conectada. RFC-016 retiró Connect por custodia y por datos personales.
- **CEP de Banxico sin mover dinero** (el usuario hace un SPEI desde su CLABE y captura la clave de rastreo): sin contrato y sin costo, pero agrega un paso pesado para el usuario y depende de una consulta web sin API oficial. Queda como respaldo si STP se retrasa.
- **Open Finance (p. ej. Belvo):** pide credenciales bancarias al usuario y cobra por consulta.

## 12. Preguntas abiertas
1. ¿Monto del fondeo inicial de la cuenta STP y quién lo repone?
2. ¿Se exige KYC (RFC-015) completo antes del depósito, o sólo INE validada?
3. ¿El concepto del SPEI dice "GMO PRESTAMOS VERIFICACION" o algo más corto? (Algunos bancos truncan a 40 caracteres.)
4. ¿Soporte puede desbloquear un `LOCKED` desde el panel, o sólo con reenvío?

## 13. Modo interino sin STP — coincidencia de titular (D22)

> Agregado el 2026-12-08 para la publicación en App Store y Google Play. Rige mientras no haya llaves STP en producción y se apaga solo cuando las haya (§13.7).

### 13.1 Problema
En producción no hay `STP_EMPRESA`/`STP_PRIVATE_KEY`, así que `is_mock()` es verdadero y el backend devuelve `mockVerificationCents`. La app muestra «Modo prueba: no se envió dinero real. Usa N centavos». Con eso, cualquier usuario marca como verificada cualquier CLABE. Ocultar el código no basta: RFC-017 exige `isVerified = 1` para que una CLABE sea `PRIMARY` y se pueda congelar en el préstamo (D19). Sin código, nadie podría recibir dinero.

### 13.2 Decisión D22 — Sin proveedor, la CLABE se verifica por coincidencia de titular con el KYC
Mientras no exista micro-depósito real, una CLABE queda verificada (`isVerified = 1`, `verificationMethod = 'holder_match'`) cuando cumple **todo** lo siguiente:
1. Pasa la cadena D11 existente: dígito de control, banco ABM y no duplicada.
2. El cliente ya tiene su identidad verificada (RFC-015).
3. El titular que escribe el cliente coincide con el nombre de su identificación verificada: INE, pasaporte o licencia de conducir (§13.3).

Lo que esto prueba es que el cliente declaró una cuenta **a su nombre**. No prueba que la CLABE exista ni que el cliente tenga acceso a ella. Ese hueco lo cubre D17, que ya está en la app (`SpeiFeeSheet`, `PaymentSheet`). Antes de cada SPEI, quien paga ve el titular esperado y la advertencia «Si aparece otro nombre, NO transfieras». Su propio banco le muestra el titular real de la CLABE destino. Si alguien registró una CLABE ajena con su propio nombre, el nombre no coincide en ese momento y no se transfiere.

- **Sin custodia (D1):** no se mueve dinero, ni de GMO ni de clientes.
- **Sin auto-confirmación de dinero (D5):** esto verifica un dato de registro, no un pago.

### 13.3 Regla de coincidencia
- Se normalizan ambos nombres:
  - Mayúsculas, sin acentos ni diéresis. La Ñ se conserva.
  - Sin puntuación y con espacios simples.
  - Se quitan las partículas `DE`, `DEL`, `LA`, `LAS`, `LOS`, `Y`.
- **Coincide** si los dos nombres tienen las mismas palabras, sin importar el orden. Así coinciden «GARCIA LOPEZ ANA» y «Ana García López».
- **También coincide** si el titular trae todas las palabras del nombre KYC menos una, y el nombre KYC tiene 4 palabras o más. Así coincide «ANA GARCIA LOPEZ» con el KYC «ANA SOFIA GARCIA LOPEZ» (falta el segundo nombre). Un nombre KYC de 2 o 3 palabras debe coincidir completo, así que en «NOMBRE APELLIDO APELLIDO» nunca puede faltar un apellido.
- Una palabra que no está en el nombre KYC nunca coincide.
- Abreviatura aceptada: «MA.» = «MARIA». No se aceptan iniciales sueltas: no se puede saber si la letra es de un nombre o de un apellido.
- Implementado en `smartloans_backend/modules/holderMatch.py`, con pruebas en `tests/test_bank_account_holder_match.py`.
- **Al coincidir**, `holderName` se guarda con el nombre del KYC, no con lo que escribió el cliente. La contraparte ve el nombre legal en D17 y en el contrato.

### 13.4 Si no coincide
- La cuenta queda `PENDING_VERIFICATION` con `isVerified = 0`. No hay código, ni intentos, ni reenvío.
- La app dice: «El titular de la cuenta debe ser la misma persona de {tu INE | tu pasaporte | tu licencia}. Escribe tu nombre completo, con tus dos apellidos, …». Nombra la identificación que el cliente subió (`document_type`) y, si no se conoce, dice «tu identificación». La respuesta **no** incluye el nombre de la identificación. La app ya lo tiene: lo sugiere en el campo Titular y lo muestra con «Usar este nombre».
- Sin identidad verificada, el código es `kyc_required` y el mensaje pide terminar primero la verificación de identidad.
- El cliente puede registrar otra CLABE. Soporte no puede forzar la verificación desde este flujo.
- Cuentas empresariales o mancomunadas: fuera de alcance en este modo.

### 13.5 Backend (`modules/bankAccounts.py`)
1. Nueva variable de entorno `BANK_VERIFICATION_MODE` con tres valores:
   - `mock_code`: comportamiento actual. Sólo DEV y QA.
   - `holder_match`: este §13.
   - `stp`: §1–12.
2. Si no está definida, se usa `stp` cuando `is_mock()` es falso. Cuando es verdadero, se usa `mock_code` en DEV/QA y `holder_match` en producción (`appEnv`).
3. **`mockVerificationCents` sólo se devuelve en `mock_code`.** Esto cubre los tres sitios actuales: `link`, la respuesta *replay* y `_annotate_verification`.
4. En `holder_match`, `POST /bank-account/link` hace la comparación de §13.3 en el servidor. Si coincide, en la misma transacción marca la cuenta verificada por el camino de RFC-017 paso 2, que la promueve a `PRIMARY`.
5. La respuesta lleva `verificationMode` y `verified`. Si no se verifica, lleva `code: "holder_mismatch" | "kyc_required"` y `message`.
5b. En `holder_match`, `POST /bank-account/verify` (centavos) responde 409 `method_unavailable`. Ningún código llega al cliente, y adivinar los centavos (1 en 33 con 3 intentos) no debe abrir la puerta.
6. **Cuentas pendientes heredadas:** el *replay* de `link` vuelve a evaluar la coincidencia. Basta con que el cliente vuelva a guardar su CLABE.
7. Logs: sólo `clabe=****1234` y el resultado `match`/`mismatch`. Nunca los nombres (PII).
8. No hace falta tabla ni columna nueva. `bankAccounts.verificationMethod` ya existe (`micro_deposit | provider_link | manual`) y se agrega el valor `holder_match`, cambio de documentación del SP. `verificationCents` queda sin uso en este modo.

### 13.6 Frontend (`BankAccountLink.tsx`)
- Si `verificationMethod === 'holder_match'`, desaparecen «Modo prueba», el campo de centavos, «Intentos restantes» y «Reenviar código».
- Estados:
  - **Coincide:** «Cuenta verificada: está a tu nombre.» y la tarjeta de cuenta principal.
  - **No coincide:** el texto de §13.4, con el campo de titular para corregirlo o para registrar otra CLABE.
- Antes de enviar, el campo Titular sugiere el nombre del KYC. El cliente puede editarlo, pero la verificación sólo pasa con §13.3.
- Ayuda (`help/content`): la sección de cuenta bancaria explica que la cuenta debe estar a nombre del cliente.

### 13.7 Salida del modo interino
- Al poner las llaves STP en producción, el modo pasa a `stp` sin desplegar código.
- Las cuentas `holder_match` siguen siendo válidas y los préstamos ya congelados (D19) no cambian. Las CLABEs nuevas usan micro-depósito.
- Pedir micro-depósito a las cuentas `holder_match` existentes es una decisión aparte (§13.9).

### 13.8 Rollout
1. Backend con `BANK_VERIFICATION_MODE` y pruebas unitarias de §13.3: orden, acentos, partículas, segundo nombre faltante, apellido distinto y abreviaturas.
2. QA con `BANK_VERIFICATION_MODE=holder_match`:
   - CLABE a nombre propio: se verifica sin código.
   - Nombre distinto: aparece el mensaje de §13.4.
   - Préstamo de prueba: el snapshot D19 se crea y la advertencia D17 se muestra.
3. PROD: confirmar que `mockVerificationCents` no aparece en ninguna respuesta de `/bank-account/*`.

**Rollback:** `BANK_VERIFICATION_MODE=mock_code` regresa al comportamiento actual sin desplegar.

### 13.9 Preguntas abiertas
1. ¿Las cuentas verificadas por `holder_match` deben pasar por micro-depósito cuando llegue STP, o sólo las nuevas?
2. ¿La regla de «un nombre de pila faltante» es suficiente, o se exige el nombre completo?
3. ¿El monto máximo de un préstamo debe limitarse mientras rija este modo?
