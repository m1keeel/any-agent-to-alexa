# Phase 1 Code Review (Round 2) — `any-agent-to-alexa`

**Rama revisada:** `Migueaali12/phase1-mvp` (commits `a2b59e0..24608dd`, 11 commits sobre `169aeb4`)  
**Referencias principales:** `docs/SPEC-phase1.md` (§1–§9), `AGENTS.md`, `README.md`  
**Informe previo auditado:** `docs/reviews/phase1-code-review.md`  
**Veredicto:** **`APPROVE`**

---

## 1. Resumen ejecutivo

La ronda de correcciones aplicada entre `a2b59e0` y `24608dd` ha resuelto de forma completa, limpia y sin regresiones los **2 hallazgos bloqueantes** (`B-01`, `B-02`) y los **5 hallazgos mayores** (`M-01`..`M-05`) identificados en la Ronda 1, además de corregir 1 hallazgo menor (`m-04`) y los 4 NITs (`N-01`..`N-04`).

- **Build, Typecheck y Tests:** `pnpm clean && pnpm build && pnpm typecheck && pnpm test` pasa al 100% con **18 archivos de test y 214 tests en verde** (frente a 15 archivos y 187 tests en Ronda 1: **+27 tests nuevos**).
- **Verificación E2E CLI en directorio temporal:** `init --non-interactive --config <tmpdir>/config.json` fija `storage.dbPath` dentro del directorio de configuración temporal, y `doctor --config <tmpdir>/config.json` pasa end-to-end (`ok: true`, exit `0`) sin escribir ni crear ficheros en `$HOME` ni crear/mutar la base de datos SQLite.
- **Honestidad de los tests:** Se verificó el diff completo (`169aeb4..HEAD`, 23 archivos, +820/-52 líneas) comprobando que cada nuevo test ejercita la condición real del bug y fallaría si se revirtiera el fix correspondiente.
- **Hallazgos nuevos introducidos por la ronda de fixes:** **0** (ninguna regresión ni hallazgo nuevo).

| Categoría Ronda 1 | Total | `RESUELTO` | `PARCIAL` | `NO RESUELTO` (no bloqueante) | `DISCREPANCIA` |
|---|---:|---:|---:|---:|---:|
| **BLOQUEANTE** (`B-01`..`B-02`) | 2 | **2** | 0 | 0 | 0 |
| **MAYOR** (`M-01`..`M-05`) | 5 | **5** | 0 | 0 | 0 |
| **MENOR** (`m-01`..`m-05`) | 5 | **1** (`m-04`) | **1** (`m-05`) | **3** (`m-01`..`m-03`) | 0 |
| **NIT** (`N-01`..`N-04`) | 4 | **4** | 0 | 0 | 0 |
| **Total** | **16** | **12** | **1** | **3** | **0** |

---

## 2. Tabla de verificación: Hallazgos de Ronda 1

| ID | Severidad R1 | Resumen del hallazgo | Estado R2 | Evidencia en código (`archivo:línea`) y tests |
|---|---|---|---|---|
| **`B-01`** | BLOQUEANTE | `AskSdkAlexaVerifier` exigía cabecera legacy `Signature` en vez de `Signature-256` requerida por `ask-sdk-express-adapter` | **`RESUELTO`** | `packages/alexa-skill/src/verifier.ts:94-97` busca `headerValue(input.headers, "signature-256") ?? headerValue(input.headers, "signature")` y reenvía `input.headers` intacto a `signatureVerifier.verify(body, input.headers)` (`verifier.ts:107`). Test en `packages/alexa-skill/test/verifier.test.ts:64-90` verifica aceptación de `signature-256`, preservación exacta del objeto `headers` sin reescritura y rechazo `401` cuando falta la firma. |
| **`B-02`** | BLOQUEANTE | `init --non-interactive --config <tmpdir>` escribía `dbPath` apuntando al `$HOME` real y fallaba `init` + `doctor` en directorio temporal | **`RESUELTO`** | `packages/cli/src/commands/init.ts:90-91,154-156` detecta `explicitConfigPath` y fija `storage: { dbPath: resolve(configDir, "bridge.db") }`. Test en `packages/cli/test/cli.test.ts:215-240` ejecuta `runInit` + `diagnose` sin parches manuales sobre `storage.dbPath`, verificando `initConfig.storage.dbPath === join(dir, "bridge.db")`. Confirmado además con ejecución E2E real con `HOME` aislado. |
| **`M-01`** | MAYOR | `doctor` abría `SqliteStore` disparando `recoverInterruptedJobs()` sobre una BD activa o creando el archivo SQLite por sorpresa | **`RESUELTO`** | `packages/core/src/storage/sqlite-store.ts:107,159-161` añade `recoverInterrupted?: boolean` en `StoreOptions` (default `true` para el daemon). `packages/cli/src/commands/doctor.ts:153-165` comprueba primero `!existsSync(dbPath)` (devolviendo `pass` sin crear archivo) y, si existe, abre `new SqliteStore(dbPath, { recoverInterrupted: false })`. Test en `packages/cli/test/cli.test.ts:242-284` inserta un job `"running"`, ejecuta `diagnose()` y verifica que sigue `"running"` y que una BD inexistente no se crea en disco. |
| **`M-02`** | MAYOR | Doble sustitución encadenada en `GenericCliDriver.substitute()` expandía `{{cwd}}`/`{{sessionId}}`/`{{securityMode}}` contenidos dentro de `input.prompt` | **`RESUELTO`** | `packages/drivers/src/generic-cli/index.ts:54-68` reemplaza la cadena de `.replaceAll()` por una única pasada regex: `item.replace(/\{\{(prompt|cwd|sessionId|securityMode)\}\}/g, (_match, key) => values[key] ?? "")`. Test en `packages/drivers/test/generic-cli.test.ts:74-92` pasa `prompt = "literal {{cwd}} and {{sessionId}} and {{securityMode}}"` con `cwd` y `externalSessionId` reales y comprueba que el output conserva los placeholders literales sin filtrar valores internos. |
| **`M-03`** | MAYOR | Condición de carrera en `JobManager.shutdown()`: llamaba a `entry.finalize()` antes de persistir `status: "cancelled"` en SQLite | **`RESUELTO`** | `packages/core/src/jobs/index.ts:744-774` persiste `this.store.updateJob(jobId, { status: "cancelled", completedAt: nowIso() })` y el audit log (`lines 752-766`) **antes** de invocar `entry.finalize()` (`line 768`) y `await entry.handle.cancel()` (`line 770`). Test en `packages/core/test/job-manager.test.ts:381-397` captura el resultado de `await askPromise` tras `manager.shutdown()` y verifica `result.outcome === "error"` y `result.errorCode === "JOB_CANCELLED"`. |
| **`M-04`** | MAYOR | Brechas de tests: `claude-mock.mjs` no validaba argv (`--permission-mode plan`, etc.), faltaban tests de `DriverRegistry`, `createBridgeRuntime`, `servers.start()/close()`, `runStart`, `main`/CLI parser, `SwitchContextIntent` sin slots y `DRIVER_START_FAILED` | **`RESUELTO`** | 1) `packages/drivers/test/fixtures/claude-mock.mjs:13-16` soporta `MOCK_CLAUDE_ECHO_ARGS=1` y `packages/drivers/test/claude-code.test.ts:75-112` verifica el array exacto de argv (`--permission-mode plan`, `--resume`, `--model`, `extraArgs` y `autoPermissionMode`).<br>2) `packages/drivers/test/registry.test.ts:1-67` (5 tests) cubre `DriverRegistry`.<br>3) `packages/bridge-server/test/gateway.test.ts:1-70` (3 tests) cubre `createBridgeRuntime` y rechazo de config inválida.<br>4) `packages/bridge-server/test/bridge-server.test.ts:376-426` cubre `servers.start()/close()` en puertos efímeros y rechazo de `localApi.host` no-loopback (`0.0.0.0`).<br>5) `packages/cli/test/cli.test.ts:340-385` y `packages/cli/test/index.test.ts:1-132` cubren `runStart`, `buildProgram` y `main`.<br>6) `packages/alexa-skill/test/handlers.test.ts:187-198` cubre `SwitchContextIntent` sin slots (en los 3 locales).<br>7) `packages/core/test/job-manager.test.ts:354-379` cubre `DRIVER_START_FAILED`. |
| **`M-05`** | MAYOR | `OpenCodeDriver`: concatenación de partes del mensaje del usuario cuando `part` omite `role`, y emisión espuria de `OPENCODE_STREAM_CLOSED` al fallar `prompt_async` | **`RESUELTO`** | `packages/drivers/src/opencode/index.ts:209,273-295` rastrea `roleByMessageId` desde eventos `message.updated` y exige `if (role !== "assistant") return;` (fail-closed cuando `role` es `"user"` o `undefined`). En `opencode/index.ts:421-422,430-431`, marca `settled = true` antes de `sseAbort.abort()` cuando `prompt_async` lanza o devuelve HTTP `!= 2xx`. Tests en `packages/drivers/test/opencode.test.ts:418-443` verifican ambos casos contra el servidor SSE de test. |
| **`m-01`** | MENOR | `AcpDriver`: `=== true` en capacidades (`resume: {}`) y espera fija de `1500 ms` al cancelar | `NO RESUELTO` | `packages/drivers/src/acp/index.ts:414,422,516` se mantiene sin cambios (no formaba parte del alcance obligatorio de la ronda de fixes; no bloquea Fase 1). |
| **`m-02`** | MENOR | `VoiceFormatter`: recorte de puntuación tras URLs/rutas y coincidencia en fechas con `/` | `NO RESUELTO` | `packages/core/src/voice/voice-formatter.ts:60-68,100` se mantiene sin cambios (comportamiento determinista Level 0 aceptable para MVP). |
| **`m-03`** | MENOR | `bridge-server`: sin JSON Schemas en rutas Fastify, `parseInt` en `limit` y sin `redact` explícito en Pino | `NO RESUELTO` | `packages/bridge-server/src/app.ts:198` se mantiene sin cambios (`app.ts:146-149` ya evita loguear headers/certificados en warnings de verificación). |
| **`m-04`** | MENOR | `JobManager.getResult()` no traducía `job.errorCode` con `errorSpeech()` cuando el job fallaba | **`RESUELTO`** | Corregido previamente en `474576b`: `packages/core/src/jobs/index.ts:662-667` usa `job.errorCode !== null ? errorSpeech(locale, job.errorCode) : message(locale, "failed")`. |
| **`m-05`** | MENOR | Riesgos `llm-risk-assess`: `extraArgs` después de `--permission-mode plan`, `generic-cli` sin `readOnlyFlag`, y buffers SSE sin límite en `OpenCodeDriver` | **`PARCIAL`** | `packages/drivers/src/opencode/index.ts:53-54,213-219,351-355` acota tanto el buffer SSE (`MAX_SSE_BUFFER_CHARS = 2 MiB` con `OPENCODE_STREAM_OVERFLOW`) como el texto acumulado (`MAX_TEXT_CHARS = 2 MiB`). Queda como riesgo residual de configuración que `extraArgs` en `claude-code` va al final del array de argumentos. |
| **`N-01`** | NIT | `SessionEndedRequest` devolvía `{}` sin `withShouldEndSession(true)` | **`RESUELTO`** | `packages/alexa-skill/src/handlers/index.ts:207` devuelve `input.responseBuilder.withShouldEndSession(true).getResponse()`, validado en `packages/alexa-skill/test/handlers.test.ts:119-123`. |
| **`N-02`** | NIT | Constante `ACTIVE_STATUSES` declarada y no usada en `sqlite-store.ts` | **`RESUELTO`** | Eliminada en `packages/core/src/storage/sqlite-store.ts:88-90` (commit `12ae8d8`). |
| **`N-03`** | NIT | Comentario residual mencionando Telegram en `gateway.ts` | **`RESUELTO`** | `packages/bridge-server/src/gateway.ts:19` actualizado a `/** Optional ASK verifier/skill overrides for tests and embedding. */` (commit `ef11ef1`). |
| **`N-04`** | NIT | Nombre del paquete CLI era `"any-agent-alexa"` en lugar de `"@any-agent-alexa/cli"` | **`RESUELTO`** | `packages/cli/package.json:2` renombrado a `"@any-agent-alexa/cli"` manteniendo `"bin": { "any-agent-alexa": "./dist/index.js" }` (commit `24608dd`). |

---

## 3. Verificación de honestidad de los tests ("Tests que mienten")

Se auditó cada test nuevo/modificado en `git diff 169aeb4..HEAD` para confirmar que fallaría si se revirtiera la corrección en el código de producción:

1. **`B-01` (`packages/alexa-skill/test/verifier.test.ts:64-90`):**
   - Envía únicamente `signaturecertchainurl` y `"signature-256": "mock-signature-256"` (sin `"signature"`). Si se revierte `verifier.ts:94-96` al antiguo `headerValue(input.headers, "signature")`, el test falla con `401 Missing Alexa signature headers`. Además, comprueba `expect(signature.verify.mock.calls[0]?.[1]).toEqual(sentHeaders)`, garantizando que la cabecera `signature-256` llega sin mutar al verificador de ASK SDK.
2. **`B-02` (`packages/cli/test/cli.test.ts:215-240`):**
   - Ejecuta `runInit({ configPath, nonInteractive: true, ... })` y lee el JSON generado sin modificarlo. Si se revierte `init.ts:154-156`, `expect(initConfig.storage.dbPath).toBe(join(dir, "bridge.db"))` falla inmediatamente porque `dbPath` apuntaría a `~/.any-agent-alexa/bridge.db`.
3. **`M-01` (`packages/cli/test/cli.test.ts:242-284`):**
   - Inserta un `JobRecord` con `status: "running"` en SQLite, ejecuta `await diagnose({ configPath })` y vuelve a leer el job con `{ recoverInterrupted: false }`. Si se revierte `doctor.ts:165` o `sqlite-store.ts:159`, el estado pasa a `"failed"` (`DAEMON_RESTARTED`) y `expect(reader.getJob("live-job")?.status).toBe("running")` falla. También comprueba `expect(existsSync(missingDb)).toBe(false)` antes y después de `diagnose()`.
4. **`M-02` (`packages/drivers/test/generic-cli.test.ts:74-92`):**
   - Ejecuta el subproceso fixture real (`generic-cli-mock.mjs`) con `prompt = "literal {{cwd}} and {{sessionId}} and {{securityMode}}"`. Si se revierte `generic-cli/index.ts:63-66` a `.replaceAll()` encadenados, el stdout devuelto contiene el directorio de trabajo real y `"session-should-not-leak"`, haciendo fallar `expect(...).toEqual({ type: "completed", rawText: prompt })`.
5. **`M-03` (`packages/core/test/job-manager.test.ts:381-397`):**
   - Lanza `askPromise = manager.ask(...)`, espera 50 ms a que esté `running`, ejecuta `await manager.shutdown()` y evalúa `const result = await askPromise`. Si se revierte `jobs/index.ts:752-768` (llamando a `entry.finalize()` antes de `this.store.updateJob`), `startAndWait()` lee `latest.status === "running"` y devuelve `outcome: "pending"`, haciendo fallar `expect(result.outcome).toBe("error")` y `expect(result.errorCode).toBe("JOB_CANCELLED")`.
6. **`M-04` (`packages/drivers/test/claude-code.test.ts:75-112` + otros):**
   - `claude-mock.mjs` escribe en stdout `JSON.stringify(process.argv.slice(2))` cuando `MOCK_CLAUDE_ECHO_ARGS === "1"`. Si se eliminara `--permission-mode plan` en `claude-code/index.ts:128-129`, `expect(args).toEqual([...])` fallaría de inmediato.
7. **`M-05` (`packages/drivers/test/opencode.test.ts:418-443`):**
   - El servidor HTTP/SSE de test emite `message.updated` (`role: "user"`) seguido de `message.part.updated` **sin campo `role` en `part`** (`text: "USER PROMPT LEAK"`), y luego el mensaje `"assistant"`. Si se revierte `opencode/index.ts:273-295`, `"USER PROMPT LEAK"` se concatena al resultado y `expect(completed).toEqual({ type: "completed", rawText: "Assistant answer" })` falla. El segundo test fuerza HTTP `503` en `POST /prompt_async` y espera 50 ms verificando que no se emite ningún evento `error` (`OPENCODE_STREAM_CLOSED`) tras el rechazo de `startRun()`.

---

## 4. Reproducción propia: Build, Typecheck, Test y CLI E2E

### 4.1 Build, Typecheck y Suite completa de Tests
Ejecutado en `/Users/mikel/orca/workspaces/any-agent-to-alexa/phase1-mvp` (Node `v24.13.0`):

```text
$ pnpm clean && pnpm build && pnpm typecheck && pnpm test
$ pnpm -r exec rm -rf dist *.tsbuildinfo
$ tsc -b
$ pnpm -r exec tsc --noEmit
$ vitest run

 ✓ packages/cli/test/cli.test.ts (14 tests) 59ms
 ✓ packages/bridge-server/test/bridge-server.test.ts (13 tests) 177ms
 ✓ packages/alexa-skill/test/handlers.test.ts (51 tests) 12ms
 ✓ packages/drivers/test/opencode.test.ts (10 tests) 365ms
 ✓ packages/core/test/storage.test.ts (9 tests) 9ms
 ✓ packages/drivers/test/generic-cli.test.ts (11 tests) 467ms
 ✓ packages/alexa-skill/test/skill-package.test.ts (13 tests) 5ms
 ✓ packages/drivers/test/claude-code.test.ts (11 tests) 534ms
 ✓ packages/cli/test/index.test.ts (3 tests) 10ms
 ✓ packages/core/test/router.test.ts (13 tests) 9ms
 ✓ packages/core/test/config.test.ts (14 tests) 6ms
 ✓ packages/alexa-skill/test/verifier.test.ts (11 tests) 5ms
 ✓ packages/drivers/test/registry.test.ts (5 tests) 3ms
 ✓ packages/core/test/policy.test.ts (4 tests) 3ms
 ✓ packages/bridge-server/test/gateway.test.ts (3 tests) 9ms
 ✓ packages/core/test/voice.test.ts (8 tests) 3ms
 ✓ packages/drivers/test/acp.test.ts (9 tests) 1925ms
 ✓ packages/core/test/job-manager.test.ts (12 tests) 7381ms

 Test Files  18 passed (18)
      Tests  214 passed (214)
   Duration  7.72s
```

### 4.2 Prueba E2E de `init` + `doctor` en directorio temporal con `$HOME` aislado
Se ejecutó el binario compilado (`packages/cli/dist/index.js`) apuntando `HOME` a un directorio vacío (`$TMP_E2E/fake-home`) y `--config` a `$TMP_E2E/cfg/config.json`:

1. `HOME="$FAKE_HOME" node packages/cli/dist/index.js init --non-interactive --config "$TMP_E2E/cfg/config.json" --app-id amzn1.ask.skill.test --user-id amzn1.ask.account.test --agent generic-cli` → **exit `0`**.
   - `config.json` creado con permisos `0600`, directorio `cfg/` con `0700`, `skill-package/` copiado en `$TMP_E2E/cfg/skill-package`.
   - `storage.dbPath` quedó fijado a `"$TMP_E2E/cfg/bridge.db"`.
2. `HOME="$FAKE_HOME" node packages/cli/dist/index.js doctor --config "$TMP_E2E/cfg/config.json" --json` → **exit `0`**, `"ok": true`, los 8 checks en `"pass"`.
3. Comprobación de `$FAKE_HOME`: **completamente vacío** (`0` archivos/directorios creados en `$HOME`). Tampoco se creó `$TMP_E2E/cfg/bridge.db` como efecto secundario de `doctor`.

---

## 5. Checklist de Seguridad y Arquitectura (`SPEC-phase1.md` §9)

- [x] **DAG Integrity:** `@any-agent-alexa/core` depende únicamente de `zod` y `node:*`; `@any-agent-alexa/drivers` depende solo de `core` y `zod`; `@any-agent-alexa/alexa-skill` depende solo de `core` y `ask-sdk-*`; `@any-agent-alexa/bridge-server` une `core`, `drivers`, `alexa-skill` y `fastify`; `@any-agent-alexa/cli` expone el binario `any-agent-alexa`.
- [x] **Build & Types:** `pnpm clean && pnpm build && pnpm typecheck` compila limpiamente con `tsc -b` y `tsc --noEmit`.
- [x] **Offline Test Suite:** 18/18 suites (214/214 tests) pasan sin red externa ni hardware Echo.
- [x] **No Shell Injection:** Todos los `spawn()` en `claude-code`, `acp` y `generic-cli` usan `{ shell: false }` con arrays de argumentos explícitos y sustitución en una sola pasada (`M-02`).
- [x] **Fail-Closed Auth & Policy:**
  - `POST /alexa` verifica `SignatureCertChainUrl` + `Signature-256` (con fallback a `Signature`), `TimestampVerifier`, `applicationId` (`403`) y `allowedUserIds` (`403`).
  - `devBypassSignature` está prohibido cuando `NODE_ENV === "production"` tanto en `BridgeConfigSchema` como en `AskSdkAlexaVerifier`.
  - `localApi` valida host loopback tanto en Zod como en `servers.start()` y corre en puerto separado de `publicApp`.
  - `confirm-write` y `needs_approval` fallan en modo fail-closed (`POLICY_CONFIRM_WRITE_UNSUPPORTED_IN_PHASE1`, `APPROVAL_REQUIRED_UNSUPPORTED_IN_PHASE1`).
- [x] **Wait-with-Budget & Crash Recovery:** `syncBudgetMs` devuelve respuesta síncrona si termina a tiempo o `pending` en background sin timers huérfanos, limita concurrencia a 1 job activo por `(userId, agentId)`, persiste `cancelled` antes de despertar waiters en `shutdown()` (`M-03`) y marca jobs interrumpidos como `DAEMON_RESTARTED` al iniciar el daemon.
- [x] **CLI Verification:** `init --non-interactive` + `doctor` pasan end-to-end contra un directorio temporal sin tocar `$HOME`.

---

## 6. Riesgos residuales no bloqueantes (a tener en cuenta para Producción / Fase 2)

Ninguno de los siguientes puntos incumple `docs/SPEC-phase1.md` ni bloquea la aprobación de Fase 1, pero conviene tenerlos registrados:

1. **Verificación de `Signature-256` si un cliente legacy envía solo `Signature` (`packages/alexa-skill/src/verifier.ts:94-108`):**
   - El pre-check acepta `signature-256 ?? signature`, pero el verificador por defecto de `ask-sdk-express-adapter@2.14.0` (`SkillRequestSignatureVerifier`) exige internamente la cabecera `Signature-256` (RSA-SHA256). Como Alexa envía `Signature-256` en todas las peticiones actuales, el tráfico real de Alexa funciona correctamente; una petición que solo enviase la cabecera SHA-1 obsoleta `Signature` seguirá siendo rechazada con `401` dentro de `SkillRequestSignatureVerifier` (comportamiento seguro fail-closed).
2. **Negociación de capacidad `resume` como objeto en agentes ACP v1 (`m-01`, `packages/drivers/src/acp/index.ts:414,422`):**
   - `AcpDriver` comprueba `sessionCapabilities?.["resume"] === true` y `capabilities?.["loadSession"] === true`. Si un binario ACP anuncia capacidades como objeto (`resume: {}` según el esquema ACP v1), la comparación estricta con `true` caerá en el fallback `session/new` creando una sesión nueva en cada turno en lugar de reanudar. Conviene relajarlo a `Boolean(sessionCapabilities?.["resume"])` en Fase 2.
3. **Precedencia de `extraArgs` en `ClaudeCodeDriver` y redacción de logs en Fastify (`m-03` / `m-05`):**
   - En `packages/drivers/src/claude-code/index.ts:128-136`, `...config.extraArgs` se añade después de `--permission-mode plan`, por lo que un usuario que configure manualmente `--permission-mode` dentro de `extraArgs` podría sobreescribir el modo `read-only` del agente. Asimismo, al activar `logger: true` en `packages/cli/src/commands/start.ts:78`, conviene añadir `redact: ["req.headers.authorization", "req.headers.signature", "req.headers['signature-256']"]` en Pino antes de exponer logs en entornos compartidos.
