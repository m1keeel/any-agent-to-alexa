# Phase 2 Code Review — `any-agent-to-alexa`

**Rama revisada:** `Migueaali12/phase2-review` (fast-forward a `Migueaali12/phase2-implementation`, commits `2e18ea9..64b6d96`, 6 commits sobre baseline `23bf436`, 53 archivos modificados, `+7078 / -271` líneas)  
**Referencias principales:** `docs/SPEC-phase2.md` (§1–§10), `AGENTS.md`, `docs/SPEC-phase1.md`, `docs/reviews/phase1-code-review-round2.md`  
**Veredicto:** **`APPROVE WITH CHANGES`** *(0 bloqueantes, 1 hallazgo mayor no bloqueante, 4 menores, 3 nits)*

> **Justificación del veredicto:** La implementación de Fase 2 cumple íntegramente los requisitos funcionales, criptográficos, de aislamiento DAG y de cobertura de tests de `docs/SPEC-phase2.md` (§2–§10), pasando **30 suites y 464 tests** (`+108` tests respecto al baseline de 356) al 100% offline. No existe ningún hallazgo **`BLOQUEANTE`**. Se emite **`APPROVE WITH CHANGES`** debido a un hallazgo **`MAYOR`** (`M-01`: la resolución vía Admin API `POST /api/approvals/:id/resolve` no comprueba `approval.expiresAt`, permitiendo aprobar solicitudes ya expiradas) y cuatro hallazgos **`MENOR`** (`m-01`..`m-04`) de defensa en profundidad y manejo de errores que conviene corregir antes o inmediatamente después del merge.

---

## 1. Resumen ejecutivo

- **Cumplimiento completo de la especificación (`SPEC-phase2.md` §2–§10):** Se han implementado los 3 nuevos drivers (`codex`, `hermes` con `hermes acp --version >= 0.23.0` + delegación HTTP, y `http-agent` con modos `webhook`, `runs` y `openai-chat`), el gate dual de PIN verbal (`preflight` y `midrun`) con `scryptSync` + `timingSafeEqual` + lockout, la migración SQLite v1→v2 idempotente, la narración localizada de progreso de herramientas + cliente Alexa Progressive Response (`/v1/directives`), el `VoiceFormatter` Nivel 1 con fallback determinista a Nivel 0, los endpoints loopback `/api/approvals` y el comando CLI `any-agent-alexa set-pin`.
- **Integridad del DAG y cero dependencias nuevas en runtime:** `@any-agent-alexa/core` depende únicamente de `zod` y módulos nativos `node:*`; `drivers` solo de `core`, `zod` y `node:*`; `alexa-skill` solo de `core` y `ask-sdk-*`. No se ha añadido ninguna dependencia externa de runtime en ningún `package.json`.
- **Seguridad fail-closed verificada:** Todos los `spawn()` en `codex`, `hermes` y `acp` usan `{ shell: false }` con arrays explícitos de argumentos; el PIN nunca se persiste ni se escribe en `audit_logs`; el lockout cancela la tarea al alcanzar `maxPinAttempts`; y tanto `HttpProgressiveResponseClient` como `VoiceFormatter.formatForSpeechAsync` acotan sus llamadas con `Promise.race` + `clearTimeout` sin lanzar rechazos no manejados ni comprometer el presupuesto de 8 s de Alexa.
- **Suite de tests honesta y reproducible:** `pnpm clean && pnpm build && pnpm typecheck && pnpm test` compila sin errores y pasa **30 archivos de test / 464 tests** en `~7.7 s` sin red externa ni hardware Echo.
- **Hallazgos identificados (0 bloqueantes):** 1 `MAYOR` (`M-01`), 4 `MENOR` (`m-01`..`m-04`) y 3 `NIT` (`N-01`..`N-03`).

| Severidad | Cantidad | IDs |
|---|---:|---|
| **BLOQUEANTE** | **0** | *(ninguno)* |
| **MAYOR** | **1** | `M-01` |
| **MENOR** | **4** | `m-01`, `m-02`, `m-03`, `m-04` |
| **NIT** | **3** | `N-01`, `N-02`, `N-03` |
| **Total** | **8** | |

---

## 2. Hallazgos detallados (ordenados por severidad)

### BLOQUEANTE

*No se ha encontrado ningún hallazgo bloqueante.*

---

### MAYOR

#### `M-01` — `JobManager.resolveApprovalById()` no verifica `approval.expiresAt` y permite ejecutar aprobaciones expiradas desde la Admin API
- **Ubicación:** `packages/core/src/jobs/index.ts:627-677` (comparar con `confirmPin` en `packages/core/src/jobs/index.ts:479-508`).
- **Evidencia:**
  En `confirmPin()` (`jobs/index.ts:479`), antes de aprobar se comprueba:
  ```ts
  if (Date.parse(approval.expiresAt) <= Date.now()) {
    this.store.updatePendingApprovalStatus(approval.id, "expired");
    ...
  ```
  Sin embargo, en `resolveApprovalById(approvalId, approved)` (`jobs/index.ts:627-677`), únicamente se comprueba `if (!isPendingApproval(approval))` (`status === "pending"`). Como la expiración es *lazy* (no hay un timer en background que cambie `status` a `"expired"` al cumplirse `approvalTtlMs`), una aprobación cuya ventana `expiresAt` ya venció sigue teniendo `status === "pending"` en SQLite si el usuario no invocó `ConfirmPinIntent` tras el vencimiento. Si en ese momento se llama a `POST /api/approvals/:id/resolve` con `{ "approved": true }`, `resolveApprovalById()` pasa directamente a `this.approveAndWait(approval, ...)` (`línea 669`), marca la aprobación como `"approved"` y arranca o reanuda el driver con permisos de escritura.
- **Impacto:** Incumple la ventana temporal `security.approvalTtlMs` (por defecto 3 minutos, `SPEC-phase2.md` §3.2 y §3.5) en el canal out-of-band de administración: una solicitud `confirm-write` abandonada horas antes puede ser ejecutada accidentalmente mediante `/api/approvals/:id/resolve`, y `GET /api/approvals?status=pending` sigue listándola como pendiente indefinidamente.
- **Corrección concreta:**
  En `resolveApprovalById()` (`packages/core/src/jobs/index.ts:636-639`), antes de procesar `approved`, verificar `Date.parse(approval.expiresAt) <= Date.now()`. Si ha expirado, marcar `this.store.updatePendingApprovalStatus(approval.id, "expired")`, llamar a `this.respondHeldApproval(approval, false)`, cancelar el job con `"APPROVAL_EXPIRED"` si no es terminal, registrar el audit log `"approval_expired"` y devolver `{ found: true, resolved: false, approval: this.store.getPendingApproval(approvalId) ?? approval, job: this.store.getJob(approval.jobId) }`.

---

### MENOR

#### `m-01` — `GetStatus` y `GetResult` sobre un job cancelado por `APPROVAL_EXPIRED`, `PIN_LOCKED_OUT` o `APPROVAL_REJECTED` pierden la causa específica y hablan `"La tarea ha sido cancelada"`
- **Ubicación:** `packages/core/src/jobs/index.ts:1440-1443` y `1506-1510` (comparar con `resultFromJob()` en `packages/core/src/jobs/index.ts:1225-1237`).
- **Evidencia:**
  `resultFromJob()` (`jobs/index.ts:1225-1237`) distingue explícitamente cuando `latest.status === "cancelled"` tiene `latest.errorCode === "APPROVAL_EXPIRED"` o `"PIN_LOCKED_OUT"`:
  ```ts
  speechText:
    latest.errorCode === "APPROVAL_EXPIRED"
      ? message(locale, "approvalExpired")
      : latest.errorCode === "PIN_LOCKED_OUT"
        ? message(locale, "pinLockedOut")
        : message(locale, "cancelled"),
  ```
  En cambio, `getStatus()` (`líneas 1440-1443`) y `getResult()` (`líneas 1506-1510`) devuelven incondicionalmente `message(effectiveLocale, "cancelled")` para todo `job.status === "cancelled"`, ignorando `job.errorCode`.
- **Impacto:** Si un job en espera de aprobación mid-run o pre-flight se cancela por lockout de PIN, expiración o rechazo desde Admin API y el usuario pregunta *"Alexa, cómo va"* o *"léeme el resultado"*, Alexa responde genéricamente que la tarea fue cancelada sin indicar que se bloqueó por intentos de PIN o que expiró la ventana de confirmación.
- **Corrección concreta:**
  Unificar la resolución de `speechText` para jobs con `status === "cancelled"` en `getStatus()`, `getResult()` y `resultFromJob()` usando `job.errorCode !== null ? errorSpeech(effectiveLocale, job.errorCode) : message(effectiveLocale, "cancelled")` (ajustando `APPROVAL_REJECTED` en `errorSpeech` si se desea un mensaje específico o `"cancelled"`).

#### `m-02` — `CodexDriver` permite que `config.extraArgs` sobreescriba `--sandbox read-only` al colocarse después del flag de sandbox (`LLM06 Excessive Agency`)
- **Ubicación:** `packages/drivers/src/codex/index.ts:69-92`.
- **Evidencia:**
  ```ts
  const flags: string[] = [
    "--sandbox",
    input.securityMode === "read-only" ? "read-only" : config.writeSandbox,
  ];
  ...
  flags.push(...config.extraArgs);
  ```
  Al igual que el riesgo residual `m-05` documentado en Fase 1 para `claude-code`, `config.extraArgs` se concatena **después** de `--sandbox read-only` sin filtrar flags de permisos (`--sandbox`, `-s`, `--full-auto`, `--dangerously-bypass-approvals-and-sandbox`).
- **Impacto:** Si un archivo `config.json` incluye `--full-auto` o `--sandbox danger-full-access` en `driverConfig.extraArgs`, el CLI de Codex dará precedencia al último flag y ejecutará comandos con escritura en un agente configurado como `securityMode: "read-only"`.
- **Corrección concreta:**
  Colocar `...config.extraArgs` **antes** de `["--sandbox", ...]` en `buildCodexArgs()`, o rechazar en `CodexConfigSchema` / `buildCodexArgs()` flags de sandbox/aprobación dentro de `extraArgs` cuando `input.securityMode === "read-only"`.

#### `m-03` — `detectHermesVersion()` no reenvía `options.env` a `buildSpawnEnv()`
- **Ubicación:** `packages/drivers/src/hermes/version.ts:91-116` y `packages/drivers/src/hermes/index.ts:87-88,152,180`.
- **Evidencia:**
  `detectHermesVersion(binary, options)` declara `options: DetectHermesVersionOptions = {}` con `{ env?: NodeJS.ProcessEnv; timeoutMs?: number }` (`version.ts:28-31`), pero en la línea 112 invoca:
  ```ts
  child = spawn(binary, ["acp", "--version"], {
    shell: false,
    env: buildSpawnEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  ```
  ignorando `options.env`. Además, `HermesDriver` no pasa `config.env` al llamar a `this.detectVersion(binary)` en `inspect()`, `healthcheck()` ni `startRun()`.
- **Impacto:** Cuando Hermes se instala en un entorno Python/uv/conda que depende de variables definidas en `driverConfig.env` (por ejemplo `PYTHONPATH`, `UV_TOOL_DIR`, `PATH` personalizado o `HERMES_HOME`), `hermes acp --version` puede fallar aunque el `initializeAcp` y `AcpDriver.startRun` sí reciban `config.env`.
- **Corrección concreta:**
  Pasar `buildSpawnEnv(options.env)` en `packages/drivers/src/hermes/version.ts:112` (y comprobar `isExecutableAvailable` con el `PATH` combinado si aplica), y propagar `config.env` desde `HermesDriver` a `detectVersion(binary, config.env)`.

#### `m-04` — `JobManager.ask()` y `approveAndWait()` no capturan excepciones síncronas si `driverConfig` es inválido al llamar a `registry.getDriver()`
- **Ubicación:** `packages/core/src/jobs/index.ts:376,749` y `packages/drivers/src/generic-cli/index.ts:76`.
- **Evidencia:**
  En `ask()` (`jobs/index.ts:376`) y `approveAndWait()` (`jobs/index.ts:749`), `const driver = this.registry.getDriver(agent.driver, agent.driverConfig);` se invoca **fuera** del bloque `try / catch` de `driver.startRun()`. Para `generic-cli`, `DriverRegistry.getDriver("generic-cli", config)` instancia `new GenericCliDriver({ config })`, cuyo constructor ejecuta `GenericCliConfigSchema.parse(options.config)` (`generic-cli/index.ts:76`). Si `JobManager` se usa programáticamente con un `driverConfig` inválido (sin pasar antes por `createBridgeRuntime`), `ask()` o `confirmPin()` lanzan un `ZodError` no capturado dejando el job recién insertado en SQLite en estado `"queued"` o `"needs_approval"` permanentemente.
- **Impacto:** En el arranque normal del servidor (`createBridgeRuntime`), `registry.validateDriverConfig()` valida antes todos los agentes habilitados, por lo que no ocurre en producción estándar; pero en usos embebidos o si se muta `config.agents` en caliente, deja un job huérfano no terminal en la base de datos.
- **Corrección concreta:**
  Envolver `this.registry.getDriver(...)` en un bloque `try / catch` dentro de `ask()` y `approveAndWait()` que marque el job como `"failed"` (`DRIVER_CONFIG_INVALID` / `DRIVER_START_FAILED`) y devuelva `{ outcome: "error", ... }`.

---

### NIT

- **`N-01` (`docs/SPEC-phase2.md:67` vs `800-831` y `packages/alexa-skill/skill-package/interactionModels/custom/*.json:80-89`):** El árbol de directorios de la sección 2 de la spec menciona en un comentario `(codex, openclaw, http)`, mientras que la sección 5.3 de la misma spec especifica textualmente *"Add `"codex"` and `"openclaw"` to the `AGENT_NAME` custom slot type values"*. El código y los tests siguen fielmente la sección 5.3 (`"codex"` y `"openclaw"`). Añadir `"http"` como valor o sinónimo opcional en `AGENT_NAME` evitaría cualquier ambigüedad si el usuario dice *"cambia a HTTP"*.
- **`N-02` (`packages/core/src/voice/locales/en.json:37`, `es.json:37` y `packages/core/src/jobs/index.ts:1243-1246`):** `JobManager.resultFromJob()` pasa `{ agent: agentDisplayName, summary: approval?.summary ?? ... }` a `message(locale, "pinRequiredMidrun", ...)`, tal como indica `SPEC-phase2.md` §3.5.B, pero las plantillas `pinRequiredMidrun` definidas en `SPEC-phase2.md` §8 (`en.json` y `es.json`) solo usan `{agent}` y no incluyen `{summary}`. Esto es en realidad más seguro para voz (evita leer comandos crudos en inglés por TTS), pero conviene tener presente que `summary` se ignora en la plantilla por defecto.
- **`N-03` (`packages/bridge-server/src/app.ts:212-215` y `251-255`):** Al igual que en `/api/jobs` de Fase 1 (`m-03`), `/api/approvals` parsea `limit` con `Number.parseInt(rawLimit, 10)`, lo que acepta cadenas parcialmente numéricas como `?limit=10abc` convirtiéndolas en `10`. Validar `/^\d+$/.test(rawLimit)` haría la validación de query params más estricta.

---

## 3. Matriz de cumplimiento de la especificación (`docs/SPEC-phase2.md`)

| Sección SPEC | Requisito | Estado | Evidencia (`archivo:línea`) y notas |
|---|---|---|---|
| **§1.1 / §2 / §10** | Preservación estricta del DAG y layout del monorepo sin nuevas dependencias runtime | **CUMPLIDO** | `packages/*/package.json` sin cambios de dependencias. Verificado con búsqueda de imports en `packages/core/src`, `packages/drivers/src` y `packages/alexa-skill/src`. |
| **§3.1** | Contratos actualizados: `ApprovalKind`, `ApprovalStatus`, `PendingApprovalRecord`, `JobRecord.toolCallCount`, `AskBridgeInput.onProgress`, `AskBridgeResult.approvalId`, `ConfirmPinInput/Result`, `ResolveApprovalResult`, `BridgeGateway.confirmPin` | **CUMPLIDO** | `packages/core/src/contracts/index.ts:62-280`. Incluye además `resolveApproval?` y `listApprovals?` opcionales en `BridgeGateway`. |
| **§3.2** | Esquemas Zod: `DriverKindSchema` (7 drivers), `SecurityConfigSchema` (refinement `pinHash`/`pinSalt` juntos), `ProgressiveResponseConfigSchema`, `LlmSummarizerConfigSchema` | **CUMPLIDO** | `packages/core/src/config/index.ts:12-107,121,148,177`. Tests en `packages/core/test/config.test.ts:37-129`. |
| **§3.3** | Migración SQLite `SCHEMA_V2` (`jobs.tool_call_count`, columnas en `pending_approvals`, índice `idx_pending_approvals_user_status`, tabla `pin_attempts`), `recoverInterruptedJobs()` cancelando aprobaciones pendientes, y nuevos métodos en `SqliteStore` | **CUMPLIDO** | `packages/core/src/storage/sqlite-store.ts:91-108,217-225,238-260,414-429,567-745`. Tests en `packages/core/test/security-store.test.ts:65-317`. |
| **§3.4** | `PolicyEngine` y criptografía de PIN: `PIN_FORMAT_REGEX = /^\d{4,8}$/`, `hashPin` (`scryptSync`, salt 16 bytes, hash 32 bytes), `verifyPin` (`timingSafeEqual`), `hasConfiguredPin`, `verifyUserPin` | **CUMPLIDO** | `packages/core/src/policy/index.ts:6-116`. Tests en `packages/core/test/policy.test.ts:71-136`. |
| **§3.5.A** | Gate Pre-Flight `confirm-write` en `JobManager.ask()`: fail-closed con `PIN_NOT_CONFIGURED` si no hay PIN; crea job `needs_approval` + `pending_approvals` (`kind: "preflight"`) sin arrancar el driver | **CUMPLIDO** | `packages/core/src/jobs/index.ts:252-349`. Tests en `packages/core/test/job-manager.test.ts:252-277` y `packages/core/test/job-approvals.test.ts:146-195`. |
| **§3.5.B** | Gate Mid-Run `needs_approval`: en `read-only` o sin `approvalGate` rechaza y falla con `READ_ONLY_WRITE_DENIED`; en `confirm-write` transiciona a `needs_approval`, inserta `kind: "midrun"` y despierta waiters síncronos inmediatamente | **CUMPLIDO** | `packages/core/src/jobs/index.ts:1040-1101,1238-1252`. Tests en `packages/core/test/job-approvals.test.ts:283-373`. |
| **§3.5.C** | `JobManager.confirmPin()`: comprueba lockout, busca última aprobación pendiente, verifica expiración (`APPROVAL_EXPIRED`), verifica PIN, decrementa intentos / bloquea en `maxPinAttempts` cancelando el job, o resetea intentos y ejecuta `approveAndWait` | **CUMPLIDO** | `packages/core/src/jobs/index.ts:453-583`. Tests en `packages/core/test/job-approvals.test.ts:147-281`. |
| **§3.5.D** | Ejecución compartida (`approveAndWait` y `resolveApprovalById`): arranca driver en `preflight` o llama a `handle.respondApproval(id, true/false)` en `midrun` | **CUMPLIDO (con `M-01`)** | `packages/core/src/jobs/index.ts:627-821`. Falta chequeo de `expiresAt` cuando la aprobación entra por `resolveApprovalById` (`M-01`). |
| **§3.5.E** | Limpieza en cancelación y `shutdown`: `cancelPendingApprovalsForJob(job.id)` y rechazo de aprobaciones retenidas en el driver | **CUMPLIDO** | `packages/core/src/jobs/index.ts:917-932,1566-1605,1610-1646,1653-1689`. |
| **§3.6** | Narración en vivo de progreso (Mecanismo 1: `formatToolProgressSpeech` con 7 categorías y sufijo de pasos en `getStatus`/`getResult`; callback `onProgress` para Mecanismo 2) | **CUMPLIDO** | `packages/core/src/voice/tool-progress.ts:1-131`, `packages/core/src/jobs/index.ts:897-901,1018-1039,1367-1381`. Tests en `packages/core/test/voice-phase2.test.ts:29-120` y `packages/core/test/job-approvals.test.ts:474-553`. |
| **§3.7** | `VoiceFormatter` Nivel 1 (`formatForSpeechAsync`): preserva `formatForSpeech` síncrono, fast-path para texto corto o `preFormattedSummary`, `POST /chat/completions` con timeout estricto y fallback silencioso a Nivel 0 | **CUMPLIDO** | `packages/core/src/voice/voice-formatter.ts:114-191`, integrado en `packages/core/src/jobs/index.ts:967-1001`. Tests en `packages/core/test/voice-phase2.test.ts:122-261`. |
| **§4.1** | Soporte mid-run `respondApproval` en `AcpDriver` y `OpenCodeDriver` (auto-allow tras pre-flight por defecto; retención con `requireMidRunPin: true`; rechazo en `cancel()`/salida) | **CUMPLIDO** | `packages/drivers/src/acp/index.ts:274-281,355-446,780-782` y `packages/drivers/src/opencode/index.ts:46-47,142,257,384-417,617-620,637-640`. Tests en `packages/drivers/test/acp.test.ts:101-153` y `packages/drivers/test/opencode.test.ts:381-429`. |
| **§4.2** | Driver nativo `codex` (`codex exec --json` / `codex exec resume`, `--sandbox read-only` vs `writeSandbox`, `shell: false`, parser JSONL y `healthcheck`) | **CUMPLIDO** | `packages/drivers/src/codex/index.ts:1-373`. Tests en `packages/drivers/test/codex.test.ts:1-208`. |
| **§4.3** | Driver `hermes` (`resolveHermesBinary` en `PATH`, `~/.local/bin/hermes`, `$HERMES_HOME/bin/hermes`; `<binary> acp --version >= 0.23.0`; normalización `<tool>: <preview>`; detección `HERMES_NO_PROVIDER`; delegación `transport: "http"`) | **CUMPLIDO** | `packages/drivers/src/hermes/version.ts:1-202`, `packages/drivers/src/hermes/index.ts:1-218`, `packages/drivers/src/acp/index.ts:88-109,469-489,699-706,729-738`. Tests en `packages/drivers/test/hermes.test.ts:1-216`. |
| **§4.4** | Driver `http-agent` (`webhook`, `runs` con polling + progreso + `/cancel`, `openai-chat`, auth Bearer / `bearerTokenEnv`, `401`/`403` → `HTTP_AGENT_AUTH_FAILED`, `fetchImpl` inyectable) | **CUMPLIDO** | `packages/drivers/src/http-agent/index.ts:1-590`. Tests en `packages/drivers/test/http-agent.test.ts:1-326`. |
| **§5.1** | Handler real de `ConfirmPinIntent` (trim de slot `pin`, reprompt cuando falta/está vacío, llamada a `gateway.confirmPin`, `shouldEndSession: false`) | **CUMPLIDO** | `packages/alexa-skill/src/handlers/index.ts:273-291`. Tests en `packages/alexa-skill/test/progressive.test.ts:248-334`. |
| **§5.2** | Cliente Alexa Progressive Response (`HttpProgressiveResponseClient`, `POST /v1/directives` `VoicePlayer.Speak`, timer `delayMs` cancelado en `finally`, swallow de errores) | **CUMPLIDO** | `packages/alexa-skill/src/progressive.ts:1-80`, `packages/alexa-skill/src/handlers/index.ts:93-157`. Tests en `packages/alexa-skill/test/progressive.test.ts:67-246`. |
| **§5.3** | Modelos de interacción (`es-ES.json`, `es-MX.json`, `en-US.json`): `"codex"` y `"openclaw"` en `AGENT_NAME` y 5 samples naturales en `ConfirmPinIntent` | **CUMPLIDO** | `packages/alexa-skill/skill-package/interactionModels/custom/{es-ES,es-MX,en-US}.json:50-60,80-90`. Tests en `packages/alexa-skill/test/skill-package.test.ts:45-58`. |
| **§6** | Endpoints loopback en `bridge-server` (`localApp`): `GET /api/approvals` y `POST /api/approvals/:id/resolve` (nunca en `publicApp`) | **CUMPLIDO** | `packages/bridge-server/src/app.ts:248-290`. Tests en `packages/bridge-server/test/approvals.test.ts:125-263`. |
| **§7.1** | Comando CLI `any-agent-alexa set-pin` (`-c/--config`, `--pin`, `--clear`, prompt oculto en TTY, escritura atómica `0600`) | **CUMPLIDO** | `packages/cli/src/commands/set-pin.ts:1-198`, `packages/cli/src/index.ts:110-122`. Tests en `packages/cli/test/cli.test.ts:284-352`. |
| **§7.2** | Actualización de `init` (7 drivers + `--pin`) y `doctor` (`security:confirm-write` valida PIN; inspección de `hermes`) | **CUMPLIDO** | `packages/cli/src/commands/init.ts:12-20,62-77,165-178`, `packages/cli/src/commands/doctor.ts:120-160,246-270`. Tests en `packages/cli/test/cli.test.ts:219-282,544-590`. |
| **§8** | Nuevas claves en catálogos de voz `en.json` y `es.json` (22 claves en `messages` + 2 en `dialog` con paridad exacta de placeholders) | **CUMPLIDO** | `packages/core/src/voice/locales/{en,es}.json:35-56,77-78`. Verificado por `packages/core/test/voice.test.ts:188-209` y `packages/alexa-skill/test/i18n.test.ts:20-87`. |
| **§9** | Suite completa de tests offline por paquete (`core`, `drivers`, `alexa-skill`, `bridge-server`, `cli`) | **CUMPLIDO** | 30 archivos de test, 464 tests pasando 100% offline. |
| **§10** | Architect Audit Checklist (6 invariantes de arquitectura y seguridad) | **CUMPLIDO** | Ver sección 4 de este documento. |

---

## 4. Revisión de seguridad y Architect Audit Checklist (§10)

### 4.1 Almacenamiento y verificación criptográfica de PIN
- **Algoritmo y parámetros:** `packages/core/src/policy/index.ts:51-82` utiliza `scryptSync(normalized, Buffer.from(pinSalt, "hex"), 32)` de `node:crypto` con una sal aleatoria de 16 bytes (`randomBytes(16).toString("hex")` → 32 caracteres hex) y salida de 32 bytes (64 caracteres hex).
- **Comparación en tiempo constante:** `verifyPin()` (`policy/index.ts:78`) verifica `expected.length === actual.length && timingSafeEqual(expected, actual)` dentro de un bloque `try / catch` que devuelve `false` ante cualquier entrada o hash malformado (fail-closed).
- **Validación de formato:** `PIN_FORMAT_REGEX = /^\d{4,8}$/` rechaza longitudes fuera de 4–8 dígitos o caracteres no ASCII numéricos tanto en `hashPin()`, `verifyPin()`, `runSetPin()` como en `runInit()`.
- **Permisos en disco y escritura atómica:** `runSetPin()` (`packages/cli/src/commands/set-pin.ts:84-101`) escribe en un archivo temporal `${configPath}.tmp-${process.pid}` con modo `0o600`, aplica `chmodSync(tempPath, 0o600)`, hace `renameSync` atómico y reaplica `chmodSync(configPath, 0o600)`.

### 4.2 Ejecución Fail-Closed en modo `confirm-write`
- **Sin PIN configurado:** En `JobManager.ask()` (`packages/core/src/jobs/index.ts:253-278`), si `securityMode === "confirm-write"` y `!this.policy.hasConfiguredPin()`, la petición se deniega inmediatamente con `outcome: "rejected"`, `errorCode: "PIN_NOT_CONFIGURED"`, registrando un `audit_log` con `outcome: "denied"` **sin insertar ningún job ni invocar al driver**. Igualmente, si ocurre un evento `needs_approval` mid-run sin PIN configurado (`jobs/index.ts:1059-1064`), se rechaza en el driver (`respondApproval(id, false)`) y se falla el job con `PIN_NOT_CONFIGURED`.
- **Modo `read-only`:** Cualquier evento `needs_approval` durante un job `read-only` (`jobs/index.ts:1042-1057`) responde `false` al subproceso, cancela el driver y falla el job con `READ_ONLY_WRITE_DENIED`.

### 4.3 Lockout, expiración, limpieza de aprobaciones huérfanas y ausencia de secretos en logs
- **Lockout por fuerza bruta:** `SqliteStore.recordPinFailure()` (`packages/core/src/storage/sqlite-store.ts:699-741`) incrementa `failed_attempts` por `userId` y, al alcanzar `security.maxPinAttempts` (por defecto 3), fija `locked_until = now + lockoutDurationMs` (por defecto 5 min). En ese instante `JobManager.confirmPin()` (`jobs/index.ts:526-556`) marca la aprobación como `"rejected"`, notifica `false` al driver si estaba en mid-run y cancela el job con `PIN_LOCKED_OUT`. Intentos posteriores durante la ventana de bloqueo se rechazan inmediatamente en la línea 456 antes de tocar el PIN.
- **Limpieza de aprobaciones huérfanas:**
  - En reinicio del daemon (`recoverInterruptedJobs`, `sqlite-store.ts:240-247`): todas las filas `pending_approvals` con `status = 'pending'` pasan a `'cancelled'` con `resolved_at = now`.
  - En fallo del job (`failJob`, `jobs/index.ts:917-932`), cancelación de usuario (`cancelJobRecord`, `jobs/index.ts:1610-1613`), cancelación por código (`cancelJobWithCode`, `jobs/index.ts:1567-1570`) y apagado (`shutdown`, `jobs/index.ts:1653-1656`): se cancelan en SQLite todas las aprobaciones pendientes del job y se rechazan en el `RunHandle` activo.
- **Cero PINs o tokens en logs:** Revisados todos los `insertAuditLog` en `packages/core/src/jobs/index.ts`: en `confirmPin` solo se registra `detail: "attempts=..."`, `detail: "remaining=..."` o `lockedUntil`; el valor de `input.pin` jamás se escribe en SQLite ni en logs.

### 4.4 Aislamiento de la Admin API Loopback
- `GET /api/approvals` y `POST /api/approvals/:id/resolve` están registrados exclusivamente en `localApp` (`packages/bridge-server/src/app.ts:248-290`), nunca en `publicApp`.
- El hook `onRequest` de `localApp` (`app.ts:188-198`) protege todas las rutas `/api/*` con `checkBearer` (comparación `timingSafeEqual` en `safeTokenEquals`, `app.ts:62-69`) cuando `config.localApi.token` está definido.
- `BridgeConfigSchema` y `servers.start()` (`app.ts:336-340`) impiden enlazar `localApp` en direcciones no loopback.

### 4.5 Prevención de inyección de shell y seguridad en `hermes`
- Todos los `spawn()` nuevos (`packages/drivers/src/codex/index.ts:121,179` y `packages/drivers/src/hermes/version.ts:110`) especifican `{ shell: false }` y pasan el prompt o flags como elementos discretos del array `argv`.
- `detectHermesVersion()` (`packages/drivers/src/hermes/version.ts:110`) ejecuta estrictamente `spawn(binary, ["acp", "--version"], { shell: false })` con timeout de `3000 ms`, cumpliendo la regla crítica de Orca de no ejecutar jamás `hermes --version` sin `acp`.

### 4.6 Resiliencia de Progressive Response y `VoiceFormatter` Nivel 1
- `HttpProgressiveResponseClient.sendSpeakDirective()` (`packages/alexa-skill/src/progressive.ts:32-79`) combina `AbortSignal.timeout(this.timeoutMs)` con un `Promise.race` propio y `request.catch(() => undefined)`, capturando cualquier excepción y devolviendo `false`. En `askAgent()` (`packages/alexa-skill/src/handlers/index.ts:132-157`), el timer se limpia siempre en el bloque `finally`.
- `VoiceFormatter.formatForSpeechAsync()` (`packages/core/src/voice/voice-formatter.ts:114-191`) aplica exactamente el mismo patrón de `AbortController` + `Promise.race` + `request.catch(() => undefined)` + `clearTimeout(timeoutTimer)` en `finally`, devolviendo determinísticamente `level0` ante cualquier timeout, error de red, HTTP `!= 2xx`, JSON inválido o respuesta vacía.

---

## 5. Auditoría de honestidad de los tests ("Tests que mienten")

Se auditó cada archivo de test nuevo o ampliado en `git diff 23bf436..HEAD` para verificar que ejercita código real y que fallaría si se revirtiera la funcionalidad correspondiente:

1. **Criptografía de PIN y validación Zod (`packages/core/test/policy.test.ts:79-136` y `packages/core/test/config.test.ts:70-96`):**
   - `policy.test.ts` genera hashes reales con `scryptSync` y comprueba que dos llamadas con el mismo PIN producen sales y hashes distintos, que `verifyPin("4321", ...)` devuelve `true` y `"1234"` devuelve `false`. Si `verifyPin` no usara el hash real o devolviera siempre `true`/`false`, las aserciones opuestas en las líneas 97–101 fallarían.
   - `config.test.ts:70-82` valida que `pinHash` sin `pinSalt` (y viceversa) falla en `BridgeConfigSchema.safeParse`. Si se eliminara el `superRefine` de `SecurityConfigSchema` (`config/index.ts:83-91`), el test fallaría inmediatamente.
2. **Migración SQLite v1→v2 y crash recovery (`packages/core/test/security-store.test.ts:65-164`):**
   - El test construye manualmente una base de datos SQLite con el esquema **v1** real usando `DatabaseSync` (`líneas 68-111`), inserta un job legacy sin `tool_call_count`, la cierra y abre `new SqliteStore(dbPath)`. Si `migrate()` no ejecutara `SCHEMA_V2`, `store.getJob("legacy-job")?.toolCallCount` o `store.insertPendingApproval` (que inserta `agent_id`, `kind`, `driver_approval_id`) lanzarían un error SQL `table pending_approvals has no column named agent_id`.
   - El test de recovery (`líneas 148-163`) inserta una aprobación `'pending'`, reabre `SqliteStore` y comprueba `status === "cancelled"` y `resolvedAt !== null`. Si se revirtiera el `UPDATE pending_approvals` en `recoverInterruptedJobs()` (`sqlite-store.ts:240-247`), el estado seguiría siendo `'pending'` y el test fallaría.
3. **Flujo Pre-Flight, Mid-Run, Lockout y Expiración (`packages/core/test/job-approvals.test.ts:146-472`):**
   - En pre-flight (`líneas 147-195`), comprueba `expect(starts).toHaveLength(0)` tras `ask()` y tras un `confirmPin()` con PIN erróneo (`"0000"`), y `expect(starts).toHaveLength(1)` solo tras `confirmPin()` con `"1234"`. Si `ask()` arrancara el driver antes del PIN, `expect(starts).toHaveLength(0)` fallaría.
   - En mid-run (`líneas 284-351`), el driver emite `needs_approval` a los `20 ms` con un `syncBudgetMs: 1000`. Cuando `confirmPin` (del pre-flight) arranca el driver, `notifyWaiters` despierta la espera inmediatamente devolviendo `outcome: "needs_approval"`, y el segundo `confirmPin` invoca `respondApproval("driver-permission-1", true)` verificando `expect(approved).toBe(true)` y `outcome: "completed"`. Si `JobManager` no despertara al waiter o no llamara a `handle.respondApproval`, el test expiraría o fallaría en `expect(approved).toBe(true)`.
4. **Narración localizada y `VoiceFormatter` Nivel 1 (`packages/core/test/voice-phase2.test.ts:29-261`):**
   - `voice-phase2.test.ts:224-235` inyecta un `fetchImpl` que devuelve una promesa que **nunca se resuelve** (`new Promise<Response>(() => undefined)`) con `timeoutMs: 300`. Mide el tiempo real transcurrido (`< 2000 ms`) y verifica que devuelve exactamente la salida `level0`. Si `formatForSpeechAsync` dependiera únicamente de que `fetchImpl` respetara `AbortSignal` sin el `Promise.race` (`voice-formatter.ts:162-170`), este test se colgaría hasta el timeout de Vitest.
5. **Driver `codex` con subproceso real (`packages/drivers/test/codex.test.ts:98-208`):**
   - Ejecuta el script Node real `packages/drivers/test/fixtures/codex-mock.mjs` mediante `child_process.spawn`, vuelca `process.argv.slice(2)` en un fichero temporal `args.json` y verifica que el último argumento es literalmente `"do not shell-inject; rm -rf /"` junto con `--sandbox read-only`. Si se usara `shell: true`, el `; rm -rf /` rompería el comando; si cambiara el orden de argumentos o el parser JSONL, las aserciones sobre `args` y `events` fallarían.
6. **Driver `hermes` y detección `acp --version` (`packages/drivers/test/hermes.test.ts:61-216` y `acp.test.ts:101-153`):**
   - `hermes.test.ts` copia el binario mock a una estructura temporal `~/.local/bin/hermes` y `$HERMES_HOME/bin/hermes` verificando su descubrimiento real en filesystem (`líneas 96-120`), ejecuta `detectHermesVersion` contra `hermes-mock.mjs` validando rechazo `< 0.23.0` (`HERMES_VERSION_UNSUPPORTED`), normalización de `"terminal: pytest -q"` → `toolName: "terminal"` y detección del aviso `"⚠️ Hermes is not connected to any AI provider yet."` → `HERMES_NO_PROVIDER`.
7. **Driver `http-agent` contra servidor HTTP real (`packages/drivers/test/http-agent.test.ts:157-326`):**
   - Levanta un `http.createServer` efímero en `127.0.0.1:0` y prueba los 3 modos (`webhook`, `runs` con múltiples polls y `/cancel`, y `openai-chat`) verificando cabeceras `Authorization: Bearer ...`, payloads JSON enviados y códigos de error `HTTP_AGENT_AUTH_FAILED` y `HTTP_AGENT_RUN_FAILED`.
8. **Progressive Response y `ConfirmPinIntent` (`packages/alexa-skill/test/progressive.test.ts:67-334`):**
   - Verifica tanto el cliente HTTP (`POST /v1/directives`, headers y body `VoicePlayer.Speak`) como el ciclo de vida del timer en `askAgent`: que se envía 1 directiva cuando `gateway.ask()` tarda `60 ms > delayMs (10 ms)`, y que **no** se envía ninguna directiva cuando `gateway.ask()` termina antes de `delayMs` (`clearTimeout` en `finally`, `líneas 194-210`).
9. **Endpoints `/api/approvals` y CLI `set-pin` (`packages/bridge-server/test/approvals.test.ts:125-263` y `packages/cli/test/cli.test.ts:284-352,544-590`):**
   - `approvals.test.ts` usa `localApp.inject()` y `publicApp.inject()` contra instancias reales de `JobManager` y `SqliteStore`, comprobando `404` en `publicApp`, `401` sin token Bearer en `localApp`, y transición real del job a `completed` o `cancelled` (`APPROVAL_REJECTED`) al resolver.

---

## 6. Evidencia de verificación (ejecutada independientemente)

### 6.1 Estado del repositorio y diff respecto a baseline `23bf436`
```text
$ git log --oneline -8
64b6d96 feat(core): expose optional approval gateway helpers
c9d243c feat(cli): add set-pin and Phase 2 init/doctor support
a692d07 feat(bridge-server): expose loopback approval list and resolve endpoints
c0de1dd feat(alexa): wire ConfirmPinIntent, progressive responses and Phase 2 models
87d3d45 feat(drivers): add codex, hermes and http-agent drivers with mid-run approvals
2e18ea9 feat(core): implement Phase 2 PIN gate, approvals, storage v2 and voice upgrades
23bf436 docs: add Phase 2 specification and track spec docs
b9e148e Merge pull request #8 from Migueaali12/feat/voice-i18n-catalog

$ git diff --stat 23bf436..HEAD
 53 files changed, 7078 insertions(+), 271 deletions(-)
```

### 6.2 Build, Typecheck y Suite completa de Tests
Ejecutado en `/Users/mikel/orca/workspaces/any-agent-to-alexa/phase2-review` (Node `v24.13.0`, pnpm `12.6.0`):

```text
$ pnpm clean && pnpm build && pnpm typecheck && pnpm test
$ pnpm -r exec rm -rf dist *.tsbuildinfo
$ tsc -b
$ pnpm -r exec tsc --noEmit
$ vitest run

 ✓ packages/core/test/voice.test.ts (63 tests) 10ms
 ✓ packages/alexa-skill/test/handlers.test.ts (66 tests) 23ms
 ✓ packages/bridge-server/test/bridge-server.test.ts (13 tests) 170ms
 ✓ packages/alexa-skill/test/progressive.test.ts (14 tests) 291ms
 ✓ packages/core/test/security-store.test.ts (7 tests) 13ms
 ✓ packages/core/test/config.test.ts (19 tests) 6ms
 ✓ packages/drivers/test/opencode.test.ts (15 tests) 519ms
 ✓ packages/core/test/storage.test.ts (13 tests) 12ms
 ✓ packages/drivers/test/http-agent.test.ts (8 tests) 380ms
 ✓ packages/core/test/voice-phase2.test.ts (16 tests) 307ms
 ✓ packages/bridge-server/test/approvals.test.ts (6 tests) 215ms
 ✓ packages/cli/test/cli.test.ts (27 tests) 1239ms
 ✓ packages/drivers/test/hermes.test.ts (11 tests) 601ms
 ✓ packages/alexa-skill/test/verifier.test.ts (11 tests) 4ms
 ✓ packages/core/test/job-approvals.test.ts (13 tests) 1883ms
 ✓ packages/drivers/test/generic-cli.test.ts (11 tests) 736ms
 ✓ packages/core/test/router.test.ts (13 tests) 9ms
 ✓ packages/drivers/test/opencode-version.test.ts (10 tests) 3ms
 ✓ packages/alexa-skill/test/skill-package.test.ts (25 tests) 4ms
 ✓ packages/drivers/test/claude-code.test.ts (11 tests) 696ms
 ✓ packages/drivers/test/codex.test.ts (9 tests) 483ms
 ✓ packages/alexa-skill/test/i18n.test.ts (9 tests) 2ms
 ✓ packages/cli/test/index.test.ts (3 tests) 6ms
 ✓ packages/core/test/agent-hint.test.ts (9 tests) 4ms
 ✓ packages/drivers/test/registry.test.ts (5 tests) 3ms
 ✓ packages/core/test/policy.test.ts (9 tests) 301ms
 ✓ packages/bridge-server/test/gateway.test.ts (3 tests) 5ms
 ✓ packages/drivers/test/opencode-acp.test.ts (13 tests) 1868ms
 ✓ packages/drivers/test/acp.test.ts (12 tests) 2191ms
 ✓ packages/core/test/job-manager.test.ts (20 tests) 7382ms

 Test Files  30 passed (30)
      Tests  464 passed (464)
   Duration  7.73s
```

### 6.3 Verificación E2E CLI (`init --pin` + `set-pin` + `doctor`) con `$HOME` aislado
Se probó el binario compilado `packages/cli/dist/index.js` en un directorio temporal con `HOME` vacío:
1. `HOME="$FAKE_HOME" node packages/cli/dist/index.js init --non-interactive --config "$TMP_E2E/cfg/config.json" --app-id amzn1.ask.skill.test --user-id amzn1.ask.account.test --agent generic-cli --pin 1234` → **exit `0`** (`config.json` con `0600` y hash scrypt inicial).
2. `HOME="$FAKE_HOME" node packages/cli/dist/index.js set-pin --config "$TMP_E2E/cfg/config.json" --pin 5678` → **exit `0`** (`Verbal PIN saved to .../config.json (mode 0600)`).
3. `HOME="$FAKE_HOME" node packages/cli/dist/index.js doctor --config "$TMP_E2E/cfg/config.json" --json` → **exit `0`**, `"ok": true`, 8/8 checks en `"pass"`.
4. `$FAKE_HOME` permaneció completamente vacío (`0` archivos creados).

---

## 7. Análisis de huecos de test

Todos los casos exigidos por `docs/SPEC-phase2.md` §9 están presentes y son significativos. Como mejoras adicionales de cobertura ligadas a los hallazgos anteriores se recomiendan:

1. **Expiración en `resolveApprovalById` (`M-01`):** Añadir un test en `packages/core/test/job-approvals.test.ts` (y en `packages/bridge-server/test/approvals.test.ts`) donde se intente resolver con `approved: true` una aprobación cuyo `expiresAt` ya ha vencido, verificando que devuelve `resolved: false`, marca la aprobación como `"expired"` y cancela el job con `APPROVAL_EXPIRED` sin invocar `driver.startRun`.
2. **Mensajes de `getStatus()` / `getResult()` tras cancelación por lockout o expiración (`m-01`):** Añadir aserciones en `packages/core/test/job-approvals.test.ts` llamando a `manager.getStatus("u1", "en-US")` y `manager.getResult("u1", "en-US")` inmediatamente después de un lockout (`PIN_LOCKED_OUT`) y de una expiración (`APPROVAL_EXPIRED`).
3. **Resolución de aprobaciones en `DriverRegistry.validateDriverConfig` para los 3 nuevos drivers:** En `packages/drivers/test/registry.test.ts:23-41`, añadir llamadas explícitas a `registry.validateDriverConfig("codex", {})`, `registry.validateDriverConfig("hermes", {})` y `registry.validateDriverConfig("http-agent", { baseUrl: "http://127.0.0.1:8080" })` junto a las ya existentes de `claude-code`, `generic-cli` y `opencode`.
4. **Idempotencia de doble resolución en `POST /api/approvals/:id/resolve`:** Añadir una segunda llamada a `POST /api/approvals/:id/resolve` sobre el mismo `approvalId` ya aprobado/rechazado en `packages/bridge-server/test/approvals.test.ts` para verificar que devuelve HTTP `200` con `resolved: false` sin volver a ejecutar el job.

---

## 8. Preguntas abiertas y supuestos

1. **Comportamiento HTTP esperado al resolver una aprobación expirada o ya resuelta en `POST /api/approvals/:id/resolve` (`M-01`):** Actualmente, cuando una aprobación ya no está en `status === "pending"`, `resolveApprovalById` devuelve `{ found: true, resolved: false, approval, job }` y el endpoint HTTP responde `200 { resolved: false, ... }`. Se asume que mantener `200 { resolved: false }` (con `approval.status === "expired"`) al corregir `M-01` preserva el contrato `ResolveApprovalResult` de `SPEC-phase2.md` §3.1 y §6.
2. **Slot type `AMAZON.FOUR_DIGIT_NUMBER` en `ConfirmPinIntent` frente a PINs de 4 a 8 dígitos:** El modelo de interacción de Alexa mantiene `"type": "AMAZON.FOUR_DIGIT_NUMBER"` para el slot `pin` (introducido en Fase 1), mientras que el backend y `set-pin` aceptan 4–8 dígitos (`^\d{4,8}$`). En Alexa STT, `AMAZON.FOUR_DIGIT_NUMBER` optimiza el reconocimiento de 4 dígitos (y el diálogo `confirmPinEmpty` pide un código de 4 dígitos), pero también transcribe secuencias numéricas más largas en la mayoría de locales; si se desea soporte oficial en Alexa para 5–8 dígitos en fases futuras, podría cambiarse a `AMAZON.NUMBER`.
