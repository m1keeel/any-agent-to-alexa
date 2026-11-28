# Phase 1 Code Review — `any-agent-to-alexa`

**Rama revisada:** `Migueaali12/phase1-mvp` (commits `1cd202d..422279e` frente a `main`)  
**Referencia principal:** `docs/SPEC-phase1.md` (§1–§9), `AGENTS.md`, `README.md`  
**Veredicto:** **`CHANGES REQUIRED`**

---

## 1. Resumen ejecutivo y tabla de hallazgos

La implementación de Fase 1 logra una estructura de monorepo muy fiel al DAG de dependencias, contratos TypeScript exactos (`AgentDriver`, `BridgeGateway`, `JobRecord`), persistencia limpia con `node:sqlite` en modo WAL y ausencia de inyección de shell en los `spawn()` (`shell: false`). Sin embargo, existen **dos fallos bloqueantes** en rutas críticas de producción/verificación (verificación real de firma Alexa con `Signature-256` y fallo end-to-end de `init` + `doctor` en directorio temporal) junto con varios bugs mayores en `JobManager.shutdown()`, `doctor`, `generic-cli`, `opencode` y brechas en tests de seguridad.

| Severidad | Cantidad | IDs |
|---|---:|---|
| **BLOQUEANTE** | 2 | `B-01`, `B-02` |
| **MAYOR** | 5 | `M-01`, `M-02`, `M-03`, `M-04`, `M-05` |
| **MENOR** | 5 | `m-01`, `m-02`, `m-03`, `m-04`, `m-05` |
| **NIT** | 4 | `N-01`, `N-02`, `N-03`, `N-04` |
| **Total** | **16** | |

---

## 2. Resultado real de build, typecheck, test y CLI E2E

Comandos ejecutados directamente en el worktree `/Users/mikel/orca/workspaces/any-agent-to-alexa/phase1-mvp` (Node `v24.13.0`, pnpm `12.6.0`):

1. **`pnpm clean && pnpm build && pnpm typecheck`** (dentro del sandbox):
   - **Resultado:** `exit 0` (limpia `dist/` y `*.tsbuildinfo`, `tsc -b` compila los 5 paquetes y `pnpm -r exec tsc --noEmit` pasa sin errores).
   - **Nota:** `packages/*/tsconfig.json` solo incluye `src/**/*.ts`, por lo que `pnpm typecheck` no verifica tipos en `packages/*/test/**/*.test.ts`.
2. **`pnpm test` (`vitest run`) dentro del sandbox** (sin red/sockets TCP):
   - **Resultado:** `exit 1` — **14 passed | 1 failed (15 test files)**, **180 passed | 7 failed (187 tests)**.
   - Fallaron 7 de 8 tests en `packages/drivers/test/opencode.test.ts` (`fetch failed` / `false to be true`) porque `createOpenCodeServer()` abre un servidor HTTP real (`http.createServer` en `127.0.0.1:0`) bloqueado por el sandbox.
3. **`pnpm test` (`vitest run`) fuera del sandbox** (`BypassSandbox: true`):
   - **Resultado:** `exit 0` — **15 passed (15 test files)**, **187 passed (187 tests)**, duración `7.72s`.
4. **Prueba E2E del binario compilado (`node packages/cli/dist/index.js init` + `doctor` contra directorio temporal `/tmp/aaa-e2e-0yuKEL`):**
   - `init --non-interactive --config /tmp/aaa-e2e-0yuKEL/config.json --app-id amzn1.ask.skill.test --user-id amzn1.ask.account.test --agent generic-cli`: `exit 0`.
   - `doctor --config /tmp/aaa-e2e-0yuKEL/config.json`: **`exit 1`** con `[FAIL] sqlite: Cannot open database: EPERM: operation not permitted, mkdir '/Users/mikel/.any-agent-alexa'` (ver hallazgo `B-02`).

---

## 3. Detalle de hallazgos

### BLOQUEANTE

#### `B-01` — Verificador Alexa exige cabecera legacy `Signature` en lugar de `Signature-256` que requiere `ask-sdk-express-adapter`
- **Ubicación:** `packages/alexa-skill/src/verifier.ts:90-103` (y `packages/alexa-skill/test/verifier.test.ts:18-41`).
- **Evidencia:** `verifier.ts:91` busca `headerValue(input.headers, "signature")` y si es `undefined` devuelve inmediatamente `{ ok: false, statusCode: 401, reason: "Missing Alexa signature headers" }`. Sin embargo, la dependencia instalada `ask-sdk-express-adapter@2.14.0` (`packages/alexa-skill/node_modules/ask-sdk-express-adapter/dist/verifier/index.js:32,66-80,247`) define `const SIGNATURE_HEADER = 'Signature-256'` (RSA-SHA256) y rechaza cualquier petición que no traiga `Signature-256`.
- **Impacto:** En un despliegue real con Echo/Alexa enviando `SignatureCertChainUrl` + `Signature-256` (sin la cabecera SHA-1 obsoleta `Signature`), **el 100% de las peticiones legítimas son rechazadas con `401`** antes de llegar a `SkillRequestSignatureVerifier`. A la inversa, si llega solo `Signature`, pasa el check previo y falla dentro del verificador de ASK SDK. Los tests en `verifier.test.ts` usan un mock de `signatureVerifier` y envían `"signature": "mock-signature"`, ocultando por completo el fallo.
- **Referencia SPEC:** `docs/SPEC-phase1.md` §5.1 y §9 ("`POST /alexa` rejects missing/invalid signatures (`401`)" / flujo real Alexa sin Lambda). *Nota de ambigüedad:* la línea 695 de la SPEC menciona `"signature"` literalmente; la lectura conservadora para que `ask-sdk-express-adapter` funcione requiere aceptar `signature-256`.
- **Corrección sugerida:** Exigir `signaturecertchainurl` y `signature-256` (o aceptar `signature-256 ?? signature` al validar presencia y reenviar la cabecera tal cual al `SkillRequestSignatureVerifier`, actualizando `verifier.test.ts` y la SPEC §5.1 a `signature-256`).

#### `B-02` — `init --non-interactive --config <tmpdir>` escribe `dbPath` apuntando al `$HOME` real y falla el flujo `init` + `doctor` en directorio temporal
- **Ubicación:** `packages/cli/src/commands/init.ts:151,180,193`, `packages/core/src/config/index.ts:268`, `packages/cli/test/cli.test.ts:211`.
- **Evidencia:** `init.ts:151` pasa `storage: {}` a `parseConfig(configInput)` (`init.ts:180`). `parseConfig()` aplica el default `"~/.any-agent-alexa/bridge.db"` y lo muta con `expandHome(...)` (`core/src/config/index.ts:268`), tras lo cual `init.ts:193` serializa esa ruta ya expandida al `$HOME` real (p. ej. `/Users/mikel/.any-agent-alexa/bridge.db`) dentro de `/tmp/.../config.json`. Al ejecutar `init` + `doctor` contra un directorio temporal, `doctor` intenta crear/abrir `~/.any-agent-alexa/bridge.db` fuera del directorio temporal (fallando con `EPERM` en entornos aislados o contaminando la base de datos real del usuario). El test `packages/cli/test/cli.test.ts:211` oculta el problema reescribiendo manualmente `initConfig.storage["dbPath"] = join(dir, "bridge.db")` antes de invocar `diagnose()`.
- **Impacto:** Incumple el criterio de aceptación de §9 para verificación CLI en directorio temporal y provoca que configuraciones generadas con `--config <custom-dir>/config.json` compartan o pisen la base de datos global del usuario.
- **Referencia SPEC:** `docs/SPEC-phase1.md` §7.1, §7.3 y §9 ("`any-agent-alexa init --non-interactive` + `any-agent-alexa doctor` succeed end-to-end against a temporary directory").
- **Corrección sugerida:** Cuando `--config` apunta a una ruta explícita (o cuando `init` genera el JSON en disco), fijar `storage.dbPath` a `join(configDir, "bridge.db")` (o mantener `"~/.any-agent-alexa/bridge.db"` sin expandir en el archivo escrito si no se pasó `--config` personalizado) y eliminar el parche manual en `cli.test.ts:211`.

---

### MAYOR

#### `M-01` — `doctor` abre `SqliteStore` directamente y dispara `recoverInterruptedJobs()` sobre una BD potencialmente activa
- **Ubicación:** `packages/cli/src/commands/doctor.ts:150-175` y `packages/core/src/storage/sqlite-store.ts:156,182-196`.
- **Evidencia:** `doctor.ts:153` ejecuta `new SqliteStore(config.storage.dbPath)`. El constructor de `SqliteStore` invoca incondicionalmente `this.migrate()` y `this.recoverInterruptedJobs()` (`sqlite-store.ts:155-156`).
- **Impacto:** Ejecutar `any-agent-alexa doctor` mientras el daemon `start` está corriendo marca como `failed` (`DAEMON_RESTARTED`) todos los jobs `queued`, `running` o `needs_approval` en curso. Además, si la BD aún no existía, un comando de diagnóstico crea el fichero y sus tablas como efecto secundario.
- **Referencia SPEC:** `docs/SPEC-phase1.md` §3.3 (crash recovery es de startup del daemon) y §7.3 (comprobar apertura/escritura y `SELECT 1`, sin efectos destructivos).
- **Corrección sugerida:** Añadir una opción `{ recoverInterrupted?: boolean }` o un método estático/helper de verificación en `SqliteStore` (o abrir `DatabaseSync` en `checkDatabase` ejecutando `SELECT 1` / comprobación de escritura no destructiva sin tocar la tabla `jobs`).

#### `M-02` — Doble sustitución de placeholders en `GenericCliDriver.substitute()` permite fuga de `cwd`/`sessionId`/`securityMode` desde el `prompt`
- **Ubicación:** `packages/drivers/src/generic-cli/index.ts:54-64`.
- **Evidencia:**
  ```ts
  item
    .replaceAll("{{prompt}}", input.prompt)
    .replaceAll("{{cwd}}", cwd)
    .replaceAll("{{sessionId}}", sessionId)
    .replaceAll("{{securityMode}}", input.securityMode)
  ```
- **Impacto:** Al encadenar `.replaceAll()`, si el texto hablado por el usuario (`input.prompt`) contiene literalmente `{{cwd}}`, `{{sessionId}}` o `{{securityMode}}`, las pasadas posteriores sustituyen esas cadenas dentro del propio prompt antes de pasarlo al CLI, filtrando rutas internas del servidor o IDs de sesión al agente/herramientas externas (riesgo LLM01/LLM02).
- **Referencia SPEC:** `docs/SPEC-phase1.md` §4.6 y `AGENTS.md` §6 (tratar el transcript de voz como entrada no confiable).
- **Corrección sugerida:** Usar una sustitución en una sola pasada con expresión regular: `item.replace(/\{\{(prompt|cwd|sessionId|securityMode)\}\}/g, ...)`.

#### `M-03` — Condición de carrera en `JobManager.shutdown()` al resolver `completion` antes de persistir `cancelled` en SQLite
- **Ubicación:** `packages/core/src/jobs/index.ts:740-765` (y `packages/core/test/job-manager.test.ts:354-368`).
- **Evidencia:** En `shutdown()` (líneas 744–750), se llama primero a `entry.finalize()` (lo que resuelve la promesa `completion` esperada por `startAndWait()`), luego se hace `await entry.handle.cancel()` (cediendo al event loop) y **después** se ejecuta `this.store.updateJob(jobId, { status: "cancelled" })` en la línea 750.
- **Impacto:** Si hay una llamada `ask()` en vuelo esperando su `syncBudgetMs`, `startAndWait()` despierta en la línea 457 cuando `job.status` en SQLite todavía es `"running"` y responde `{ outcome: "pending" }` al llamador en lugar de `{ outcome: "error", errorCode: "JOB_CANCELLED" }`. El test `job-manager.test.ts:365` hace `await askPromise;` sin comprobar el valor devuelto.
- **Referencia SPEC:** `docs/SPEC-phase1.md` §3.6 (pasos 9 y 10).
- **Corrección sugerida:** Actualizar el job en SQLite (`status: "cancelled"`, `completedAt`) y escribir el audit log antes de esperar `await entry.handle.cancel()` (tal como ya hace `cancelJobRecord()` en las líneas 715–737).

#### `M-04` — Brechas de pruebas en invariantes de seguridad de `claude-code` y ausencia de tests para `start`, `createBridgeRuntime` y `DriverRegistry`
- **Ubicación:** `packages/drivers/test/claude-code.test.ts`, `packages/drivers/test/fixtures/claude-mock.mjs:4-9`, `packages/cli/test/cli.test.ts`, `packages/bridge-server/test/bridge-server.test.ts`.
- **Evidencia:**
  1. `claude-mock.mjs` ignora todos los flags recibidos salvo `--version`: nunca registra ni verifica `--permission-mode plan` (para `read-only`), `--permission-mode bypassPermissions` (para `auto`), `--resume`, `--model` ni `extraArgs`. Si se borrara la línea `claude-code/index.ts:128-132`, toda la suite `claude-code.test.ts` seguiría pasando.
  2. No existen tests unitarios para `DriverRegistry` (`packages/drivers/src/registry.ts`), `createBridgeRuntime` (`packages/bridge-server/src/gateway.ts`), `servers.start()/close()` (`packages/bridge-server/src/app.ts:273-302`), `runStart` (`packages/cli/src/commands/start.ts`), ni para el parser CLI `buildProgram`/`main` (`packages/cli/src/index.ts`).
  3. No hay test de `SwitchContextIntent` con ambos slots vacíos ni de `JobManager` cuando `driver.startRun` lanza excepción (`DRIVER_START_FAILED`).
- **Impacto:** Regresiones silenciosas en flags críticos de seguridad (`--permission-mode plan`) o en el wiring de arranque (`start.ts` / `gateway.ts`) no serían detectadas por `pnpm test`.
- **Referencia SPEC:** `docs/SPEC-phase1.md` §8 y §9 ("Offline Test Suite").
- **Corrección sugerida:** Hacer que `claude-mock.mjs` devuelva/valide los argumentos recibidos y añadir tests dedicados para los módulos de wiring y entrada CLI.

#### `M-05` — `OpenCodeDriver`: partes sin `role` en `message.part.updated` y posible emisión espuria de `OPENCODE_STREAM_CLOSED` al fallar `prompt_async`
- **Ubicación:** `packages/drivers/src/opencode/index.ts:258-270` y `384-399`.
- **Evidencia:**
  1. Líneas 260–263: `if (role !== undefined && role !== "assistant") return;`. En el protocolo SSE de OpenCode, `part` dentro de `message.part.updated` suele omitir `role` (que reside en el objeto del mensaje, no en cada part), por lo que las partes de texto del mensaje del usuario (incluida la instrucción de `VoiceFormatter`) también tienen `type === "text"` y `role === undefined`, pudiendo concatenarse en `textByPart` y corromper la respuesta hablada.
  2. Líneas 385 y 393: cuando `POST /session/:id/prompt_async` falla, se llama a `sseAbort.abort()` y se lanza `DriverError("OPENCODE_PROMPT_FAILED", ...)` sin poner `settled = true`. Si el reader SSE recibe `{ done: true }` antes de lanzar `AbortError`, `consumeSse` (línea 346) emite `{ type: "error", code: "OPENCODE_STREAM_CLOSED" }` en paralelo al rechazo de `startRun()`.
- **Impacto:** Riesgo de respuesta corrupta frente a un servidor OpenCode real y evento `error` duplicado/race en fallo de envío de prompt.
- **Referencia SPEC:** `docs/SPEC-phase1.md` §4.5.
- **Corrección sugerida:** Marcar `settled = true` antes de `sseAbort.abort()` en las líneas 385 y 393; rastrear el `role` de los mensajes vía `message.updated` (o excluir `part.messageID` del prompt del usuario) cuando `part.role` esté ausente.

---

### MENOR

#### `m-01` — `AcpDriver`: comprobación estricta `=== true` en capacidades de sesión y espera fija de `1500 ms` al cancelar
- **Ubicación:** `packages/drivers/src/acp/index.ts:414,422` y `515-520`.
- **Evidencia:** Las líneas 414 y 422 comprueban `sessionCapabilities?.["resume"] === true` y `capabilities?.["loadSession"] === true`. En ACP v1 muchas capacidades son objetos (`resume: {}`), por lo que `=== true` evalúa a `false` y fuerza `session/new` en lugar de reanudar. Por otro lado, `handle.cancel()` (líneas 515–517) ejecuta `await delay(1500)` siempre que el hijo siga vivo al enviar `session/cancel`, sin despertar antes si el subproceso sale limpiamente a los 10 ms.
- **Referencia SPEC:** `docs/SPEC-phase1.md` §4.4 y skill `acp`.
- **Corrección sugerida:** Aceptar `=== true || isObject` para `resume`, y esperar `Promise.race([waitForExit(child), delay(1500)])` antes de `terminateChild(child)`.

#### `m-02` — `VoiceFormatter`: recorte de puntuación final tras URLs/rutas y falsa coincidencia en fechas/ratios tipo `2026/11/28`
- **Ubicación:** `packages/core/src/voice/voice-formatter.ts:60,65-68,100`.
- **Evidencia:** La regex de URLs (`[^\s<>"'\])]+`) y `basename()` (que elimina `[.,;:!?]+$` dentro del valor capturado) consumen el punto final de una oración (`"See https://example.com. Next."` → `"See a link Next."`, fusionando frases). Además, la regex `\b(?:[\w.@+-]+\/){2,}[\w.@+-]+\b` convierte textos no-ruta como `2026/11/28` en `28`.
- **Referencia SPEC:** `docs/SPEC-phase1.md` §3.7 (acortar rutas Unix/Windows con `>= 3` segmentos y preservar separación de frases).
- **Corrección sugerida:** Preservar la puntuación final fuera del reemplazo de URL/ruta y limitar la regla de rutas a rutas absolutas Unix/Windows o prefijos `./` / `../` con `>= 3` segmentos.

#### `m-03` — `bridge-server`: falta de JSON Schemas de Fastify, parseo permisivo de `limit` y sin redacción explícita en Pino
- **Ubicación:** `packages/bridge-server/src/app.ts:133,198` y `packages/cli/src/commands/start.ts:64`.
- **Evidencia:** Las rutas de `publicApp` y `localApp` no declaran esquemas JSON Schema de Fastify (para validación/serialización rápida con `fast-json-stringify`). `GET /api/jobs` (`app.ts:198`) usa `Number.parseInt(rawLimit, 10)` que acepta `"10abc"` como `10`. En `start.ts:64`, `logger: true` no configura `redact` para `req.headers.authorization`, `req.headers.signature` o `req.headers.signature-256`.
- **Referencia SPEC:** `docs/SPEC-phase1.md` §6.1 y skills `fastify-best-practices` (`schemas.md`, `logging.md`).
- **Corrección sugerida:** Añadir JSON Schemas en las rutas de `localApp` y `publicApp`, validar `/^\d+$/` en `limit` y configurar `redact` en el logger Pino de `start.ts`.

#### `m-04` — `JobManager.getResult()` no traduce `job.errorCode` a mensaje localizado como `getStatus()`
- **Ubicación:** `packages/core/src/jobs/index.ts:658-667` frente a `603-609`.
- **Evidencia:** `getStatus()` invoca `errorSpeech(locale, job.errorCode)` cuando `job.status === "failed"`, mientras que `getResult()` siempre devuelve `message(locale, "failed")` genérico aunque el job tenga un `errorCode` específico (como `JOB_TIMEOUT` o `APPROVAL_REQUIRED_UNSUPPORTED_IN_PHASE1`).
- **Referencia SPEC:** `docs/SPEC-phase1.md` §3.6.
- **Corrección sugerida:** Reutilizar `errorSpeech(locale, job.errorCode)` en `getResult()` cuando `job.status === "failed"` y `job.errorCode !== null`.

#### `m-05` — Riesgos de agencia/consumo (`llm-risk-assess`): `extraArgs` en `claude-code`, `read-only` en `generic-cli` y buffers sin límite en `OpenCodeDriver`
- **Ubicación:** `packages/drivers/src/claude-code/index.ts:136`, `packages/drivers/src/generic-cli/index.ts:173-180`, `packages/drivers/src/opencode/index.ts:205,312`, `packages/core/src/voice/voice-formatter.ts:28`.
- **Evidencia:**
  1. `LLM06` (Exceso de agencia): en `claude-code/index.ts:136`, `...config.extraArgs` se añade después de `--permission-mode plan`, permitiendo que una configuración con `--permission-mode` en `extraArgs` anule silenciosamente `read-only`. En `generic-cli`, `capabilities.readOnlyFlag` es `false`, pero `PolicyEngine` permite ejecutar `read-only` sin advertencia aunque el comando no use `{{securityMode}}`.
  2. `LLM01` (Prompt injection): `VoiceFormatter.buildPrompt()` concatena la instrucción y el transcript sin delimitadores estructurales; no hay aislamiento adicional si el agente lee ficheros maliciosos del repo.
  3. `LLM10` (Consumo no acotado): `OpenCodeDriver` acumula `textByPart` y `buffer` SSE sin límite de tamaño en memoria (a diferencia del tope de 2 MiB en `GenericCliDriver`), y `healthcheck()` en `claude-code`/`acp`/`generic-cli` acumula `stderr` sin `tail()`.
- **Corrección sugerida:** Rechazar `--permission-mode` / `--dangerously-skip-permissions` en `extraArgs` cuando `securityMode === "read-only"`, acotar `buffer`/`textByPart` en `OpenCodeDriver` y limitar `stderr` en `healthcheck()`.

---

### NIT

- **`N-01` (`packages/alexa-skill/src/handlers/index.ts:206-208`):** `SessionEndedRequest` devuelve `input.responseBuilder.getResponse()` (`{}`) sin `withShouldEndSession(true)`, mientras la tabla de SPEC §5.2 indica `shouldEndSession: true` ("Empty 200 response").
- **`N-02` (`packages/core/src/storage/sqlite-store.ts:89`):** La constante `ACTIVE_STATUSES` se declara pero nunca se utiliza (las consultas SQL repiten el literal `('queued', 'running', 'needs_approval')`).
- **`N-03` (`packages/bridge-server/src/gateway.ts:19`):** Comentario residual `"Inject Telegram/ACP-style test verifiers if needed."` hace referencia a Telegram (Fase 3).
- **`N-04` (`packages/cli/package.json:2`):** El nombre del paquete es `"any-agent-alexa"` en vez de `"@any-agent-alexa/cli"` (mencionado en SPEC §2 y §7); el binario `"any-agent-alexa"` sí coincide.

---

## 4. Checklist SPEC §9 punto por punto

| Ítem §9 | Estado | Evidencia / Notas |
|---|---|---|
| **DAG Integrity:** `core` sin deps de `drivers`/`alexa-skill`/`bridge-server`/`cli`; `alexa-skill` sin `drivers` | **Cumplido** | Verificado en `packages/*/package.json`, `tsconfig.json` y `grep` de imports. `core` solo depende de `zod` y `node:*`. |
| **Build & Types:** `pnpm build` y `pnpm typecheck` tras `pnpm clean` | **Cumplido** | `pnpm clean && pnpm build && pnpm typecheck` terminó con `exit 0`. *(Nota: los archivos `test/*.test.ts` no están incluidos en `tsconfig.json`).* |
| **Offline Test Suite:** `pnpm test` pasa 100% sin red/hardware | **Cumplido (condicionado al entorno)** | Pasa **187/187** en ejecución local sin sandbox; **fallan 7/8 en `opencode.test.ts`** dentro de sandbox sin sockets TCP locales (`http.createServer` exigido por SPEC §8). |
| **No Shell Injection:** Todos los `spawn` usan `{ shell: false }` y array explícito | **Cumplido** | Los 6 `spawn()` en `packages/drivers/src/` usan `shell: false` y `args` en array; cero `exec`/`sh -c`. *(Ver `M-02` sobre doble sustitución de `{{cwd}}` en `generic-cli`).* |
| **Fail-Closed Auth & Policy:** `401`/`403` en `/alexa`, sin `devBypass` en prod, `localApi` loopback aislado, `confirm-write` bloqueado | **No cumplido (`B-01`)** | `applicationId`, `allowedUserIds`, `devBypassSignature` en prod, aislamiento `localApi` y `POLICY_CONFIRM_WRITE_UNSUPPORTED_IN_PHASE1` cumplen; **pero** `AskSdkAlexaVerifier` falla en verificación real de firmas por requerir `Signature` en vez de `Signature-256` (`B-01`). |
| **Wait-with-Budget & Crash Recovery:** sync `<5s`, background sin timers huérfanos, máx. 1 job `(userId, agentId)`, `DAEMON_RESTARTED` | **Cumplido (con defecto `M-03`)** | Carrera de presupuesto, límite de concurrencia 1 y `recoverInterruptedJobs()` funcionan; `shutdown()` tiene carrera menor de orden al cerrar jobs en vuelo (`M-03`). |
| **CLI Verification:** `init --non-interactive` + `doctor` end-to-end contra directorio temporal | **No cumplido (`B-02`)** | Falla end-to-end contra `/tmp/...` porque `init` escribe `storage.dbPath` expandido a `~/.any-agent-alexa/bridge.db` (`B-02`) y `doctor` además dispara `recoverInterruptedJobs()` (`M-01`). |

---

## 5. Skills consultadas y aportación al review

Todas consultadas en modo solo lectura desde `/Users/mikel/dev/any-agent-to-alexa/.agents/skills/`:

- **`llm-risk-assess`:** Guió el análisis de fronteras de confianza sobre transcripts de voz no confiables (`LLM01` en `VoiceFormatter.buildPrompt`, `M-02` doble sustitución en `generic-cli`), exceso de agencia (`LLM06` en `claude-code` `extraArgs` y `generic-cli` sin `readOnlyFlag`) y consumo no acotado (`LLM10` en buffers SSE de `OpenCodeDriver`).
- **`fastify-best-practices` (`schemas.md`, `content-type.md`, `error-handling.md`, `logging.md`):** Aplicada en `packages/bridge-server/src/app.ts` para revisar el parser de `rawBody`, aislamiento de plugins/listeners, ausencia de esquemas JSON Schema en rutas, validación de query params (`limit`) y redacción en Pino.
- **`typescript-advanced-types`:** Verificó la exactitud de contratos, uniones discriminadas (`NormalizedEvent`, `RouterResolution`), `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess` y ausencia de `any` / supresiones `@ts-*`.
- **`vitest`:** Permitió detectar mocks que ocultan fallos reales (`verifier.test.ts` frente a `Signature-256`, `claude-mock.mjs` sin validar `--permission-mode plan`), ausencia de aserciones tras `shutdown()` en `job-manager.test.ts` y parches en `cli.test.ts` que enmascaran `B-02`.
- **`monorepo-management`:** Usada para auditar el DAG de `pnpm-workspace.yaml`, `package.json`, `tsconfig.base.json`, Project References (`tsc -b`), extensiones `.js` en ESM `NodeNext` y exclusión de `test/` en `tsconfig`.
- **`acp`:** Usada para contrastar `packages/drivers/src/acp/index.ts` contra ACP v1: orden `initialize` → `session/new|resume|load` → `session/prompt`, rutas absolutas, códigos JSON-RPC (`-32601`), manejo de `session/request_permission` y la detección de `resume: {}` (`m-01`).
