# Phase 1 Gaps Review (Issues #2, #3, #4) — `any-agent-to-alexa`

**Rama revisada:** `Migueaali12/phase1-gaps` (`fec504b..e430406`, 11 commits sobre `main`)  
**Fuentes de verdad:** `docs/SPEC-phase1.md`, `AGENTS.md`, `README.md`, Issues [#2](https://github.com/Migueaali12/any-agent-to-alexa/issues/2), [#3](https://github.com/Migueaali12/any-agent-to-alexa/issues/3) y [#4](https://github.com/Migueaali12/any-agent-to-alexa/issues/4)  
**Veredicto:** **`APPROVE`**

---

## 1. Resumen ejecutivo

Se ha realizado una auditoría adversarial e independiente de los 11 commits de la rama `Migueaali12/phase1-gaps` (36 archivos modificados, `+3116 / -305` líneas) que cierran los tres issues detectados tras las pruebas reales de Fase 1:

- **Issue #2 (Interaction model de Alexa y extracción de agente en el bridge):** Los tres modelos (`es-ES`, `es-MX`, `en-US`) eliminan todos los arrays `"samples"` a nivel de slot y dejan `query: AMAZON.SearchQuery` como único slot de `AskAgentIntent` con carrier phrases válidas. El nuevo parser `extractAgentHint` (`packages/core/src/router/agent-hint.ts`) extrae conservadoramente el agente al inicio del transcript y entrega al driver únicamente el prompt limpio, fallando en modo fail-closed cuando el usuario nombra un agente deshabilitado.
- **Issue #3 (Soporte OpenCode 1.x y 2.x con alcance B — Orca adaptado):** El driver `opencode` detecta la versión instalada mediante `<opencodeBinary> --version` (`shell: false`, timeout `3000 ms`), aplica los floors de Orca (`1.x >= 1.18.31`, `2.x >= 2.0.14`), selecciona `HTTP+SSE` para 1.x y delega 2.x al `AcpDriver` (`<binary> acp`) forzando `OPENCODE_CLIENT=acp` y `OPENCODE_ENABLE_QUESTION_TOOL=false`. Incluye el dialecto v2 mínimo para voz (`session/load -32602` → `session/new`, `_meta["opencode/retry"]` → `progress`, errores recuperables de cuota/rate-limit y rechazo de modelo gratuito con pista accionable hacia `opencode.json`), sin introducir alcance excluido (ni cliente HTTP v2 `/api/*`, ni child sessions, ni compaction, ni `OPENCODE_CONFIG_DIR`, ni model discovery).
- **Issue #4 (Semántica de sesiones entre invocaciones de Alexa):** `LaunchRequest` invoca `gateway.startConversation(userId)`, que limpia las filas de `sessions` del usuario cuando `sessions.resetOnLaunch` es `true` (default) pero conserva `user_context.last_job_id` para que `ResultIntent` siga funcionando tras reabrir el skill. `NewConversationIntent` limpia tanto `sessions` como `last_job_id` sin borrar el historial de `jobs`. `sessions.ttlMs` aplica expiración lazy en el momento del `ask`, sin timers en background.

### Recuento de hallazgos nuevos

| Severidad | Cantidad | IDs |
|---|---:|---|
| **BLOQUEANTE** | 0 | — |
| **MAYOR** | 0 | — |
| **MENOR** | 3 | `m-01`, `m-02`, `m-03` |
| **NIT** | 2 | `N-01`, `N-02` |
| **Total** | **5** | |

---

## 2. Verificación por Issue y Criterio de Aceptación

### 2.1 Issue #2 — Interaction model de Alexa y parser de agente

| # | Criterio de aceptación / Verificación | Estado | Evidencia en código (`archivo:línea`) | Evidencia en tests (`archivo:línea`) |
|---|---|---|---|---|
| **2.1a** | Modelos `es-ES`, `es-MX`, `en-US` sin `"samples"` a nivel de slot en ningún intent | **Cumplido** | `packages/alexa-skill/skill-package/interactionModels/custom/es-ES.json:8,18-21,52`<br>`es-MX.json:8,18-21,52`<br>`en-US.json:8,18-21,52` | `packages/alexa-skill/test/skill-package.test.ts:77-86` |
| **2.1b** | `AskAgentIntent` declara únicamente `query: AMAZON.SearchQuery` y ninguna utterance mezcla `SearchQuery` con otro slot | **Cumplido** | `es-ES.json:6-15`<br>`es-MX.json:6-15`<br>`en-US.json:6-15` | `packages/alexa-skill/test/skill-package.test.ts:88-115` |
| **2.1c** | Todas las utterances de `AskAgentIntent` tienen carrier phrase antes de `{query}` (`dile a {query}`, `ask {query}`, etc.) | **Cumplido** | `es-ES.json:9-14`<br>`es-MX.json:9-14`<br>`en-US.json:9-14` | `packages/alexa-skill/test/skill-package.test.ts:117-131` |
| **2.1d** | `NewConversationIntent` incluido sin slots y con 4 samples naturales en los 3 locales | **Cumplido** | `es-ES.json:41-49`<br>`es-MX.json:41-49`<br>`en-US.json:41-49` | `packages/alexa-skill/test/skill-package.test.ts:58-75,141-145` |
| **2.2a** | `extractAgentHint`: extrae agente solo al inicio, tolerando conectores previos ES/EN (`a`, `al`, `con`, `para`, `que`, `to`, `for`, `the`), comas y comillas, y limpia conectores posteriores (`que`, `to`, `for`) | **Cumplido** | `packages/core/src/router/agent-hint.ts:11-23,126-144,200-228` | `packages/core/test/agent-hint.test.ts:11-56` |
| **2.2b** | `extractAgentHint`: preserva `"qué"` interrogativo con tilde como parte del prompt y no recorta cuando no hay agente al inicio | **Cumplido** | `packages/core/src/router/agent-hint.ts:23,130-144,227` | `packages/core/test/agent-hint.test.ts:51-70,81-85` |
| **2.2c** | `extractAgentHint`: bloquea fuzzy match sobre palabras comunes (`COMMON_WORDS`) salvo alias exacto configurado | **Cumplido** *(ver `m-01`)* | `packages/core/src/router/agent-hint.ts:30-49,175-180` | `packages/core/test/agent-hint.test.ts:58-79` |
| **2.2d** | `JobManager.parseAgentPrompt`: incluye agentes deshabilitados al extraer el hint para que el resolver falle cerrado (`AGENT_NOT_FOUND`) en vez de caer al agente activo/default | **Cumplido** | `packages/core/src/jobs/index.ts:296-306`<br>`packages/core/src/router/index.ts:113-124` | `packages/core/test/job-manager.test.ts:217-250` |
| **2.3** | Handler `AskAgentIntent`: resuelve `agentHint`, envía solo el prompt limpio a `gateway.ask()`, persiste contexto, usa contexto/default si no hay hint, reprompt si vacío, y propaga error localizado si falla cerrado | **Cumplido** *(ver `m-03`)* | `packages/alexa-skill/src/handlers/index.ts:49-71`<br>`packages/core/src/jobs/index.ts:132-143` | `packages/alexa-skill/test/handlers.test.ts:184-238,280-293` |
| **2.4** | Casos límite: nombres multi-palabra (`"Claude Code"`, `"open code"`), transcript vacío/no-string, lista de agentes vacía, alias ambiguo | **Cumplido** *(ver `m-01`)* | `packages/core/src/router/agent-hint.ts:79-116,160-170,204-207` | `packages/core/test/agent-hint.test.ts:29-38,87-92` |

### 2.2 Issue #3 — Soporte OpenCode 1.x y 2.x (Alcance B: Orca adaptado)

| # | Criterio de aceptación / Verificación | Estado | Evidencia en código (`archivo:línea`) | Evidencia en tests (`archivo:línea`) |
|---|---|---|---|---|
| **3.1a** | Detección de versión con `<opencodeBinary> --version` (`execFile`, `shell: false`, timeout `3000 ms`), parser semver (`v` prefix, prereleases) y floors `1.18.31` / `2.0.14` sin dependencias externas | **Cumplido** | `packages/drivers/src/opencode/version.ts:44-186,193-241` | `packages/drivers/test/opencode-version.test.ts:38-94` |
| **3.1b** | Matriz de selección de transporte (`version: auto\|1\|2` × `installed: 1.x\|2.x` × `transport: auto\|http\|acp`), soporte de alias `opencode2`, y códigos `OPENCODE_BINARY_NOT_FOUND`, `OPENCODE_VERSION_UNSUPPORTED`, `OPENCODE_VERSION_MISMATCH`, `OPENCODE_TRANSPORT_MISMATCH` | **Cumplido** | `packages/drivers/src/opencode/selection.ts:10-177`<br>`packages/drivers/src/opencode/index.ts:39-41` | `packages/drivers/test/opencode-version.test.ts:96-178`<br>`packages/drivers/test/opencode-acp.test.ts:179-185,206-214` |
| **3.2** | Enforcement obligatorio en ACP de `OPENCODE_CLIENT=acp` y `OPENCODE_ENABLE_QUESTION_TOOL=false`, no sobrescribible por `driverConfig.env` | **Cumplido** | `packages/drivers/src/opencode/index.ts:124-131` | `packages/drivers/test/fixtures/opencode-acp-mock.mjs:10-17`<br>`packages/drivers/test/opencode-acp.test.ts:166-177` |
| **3.3a** | Dialecto v2: `session/load` rechazado con `-32602` y `error.data === { sessionId, cwd }` cae limpiamente a `session/new` sin emitir `error` ni `session_bound` de la sesión antigua | **Cumplido** | `packages/drivers/src/acp/index.ts:86-97,525-548` | `packages/drivers/test/opencode-acp.test.ts:80-92` |
| **3.3b** | Dialecto v2: `session_info_update` con `_meta["opencode/retry"]` emite evento `progress`; notificaciones desconocidas (`opencode/session/child_update`, `opencode/compaction`, etc.) se ignoran sin error | **Cumplido** | `packages/drivers/src/acp/index.ts:367-378,400-418` | `packages/drivers/test/opencode-acp.test.ts:94-107` |
| **3.3c** | Dialecto v2: errores y `stopReason` de cuota/rate-limit mapeados a `OPENCODE_PROVIDER_LIMIT` (`recoverable: true`), y rechazo de modelo gratuito mapeado a `OPENCODE_FREE_MODEL_REFUSED` (`recoverable: true`) con pista accionable hacia `opencode.json` y mensajes de voz localizados ES/EN | **Cumplido** | `packages/drivers/src/acp/index.ts:67-79,99-133,569-594,616-625`<br>`packages/core/src/jobs/index.ts:81-84,513-516`<br>`packages/core/src/voice/messages.ts:25-31,65-78,111-124` | `packages/drivers/test/opencode-acp.test.ts:109-142`<br>`packages/core/test/job-manager.test.ts:549-576` |
| **3.4** | Exclusión de alcance respetada: sin cliente HTTP v2 bajo `/api/*`, sin child sessions, sin compaction, sin `OPENCODE_CONFIG_DIR` / `OPENCODE_CONFIG_CONTENT`, sin model discovery | **Cumplido** | `packages/drivers/src/opencode/index.ts:242-246`<br>`packages/drivers/src/acp/index.ts:375-377` | Verificado por inspección completa del diff y `grep` en `packages/` |
| **3.5** | `doctor`: reporta binario, versión, transporte y conflictos; versión bajo floor emite `warn`; no sonda agentes `opencode` deshabilitados ni falla si no hay agentes OpenCode | **Cumplido** *(ver `N-01`)* | `packages/cli/src/commands/doctor.ts:191,217-241` | `packages/cli/test/cli.test.ts:216-307` |
| **3.6** | Healthcheck: 1.x vía HTTP (`/global/health` o `/session`, validando `content-type` y rechazando HTML `200` o `401/403`); 2.x vía handshake ACP `initialize` acotado (`<= 5000 ms`) con terminación garantizada del subproceso | **Cumplido** | `packages/drivers/src/opencode/index.ts:157-229`<br>`packages/drivers/src/acp/handshake.ts:31-143` | `packages/drivers/test/opencode.test.ts:420-432,468-517`<br>`packages/drivers/test/opencode-acp.test.ts:187-204` |
| **3.7** | Tests 100% offline con servidor SSE efímero para 1.x y proceso ACP falso para 2.x | **Cumplido** | `packages/drivers/test/fixtures/opencode-acp-mock.mjs:1-195` | `packages/drivers/test/opencode.test.ts:1-518`<br>`packages/drivers/test/opencode-acp.test.ts:1-215`<br>`packages/drivers/test/opencode-version.test.ts:1-179` |

### 2.3 Issue #4 — Semántica de sesiones entre invocaciones

| # | Criterio de aceptación / Verificación | Estado | Evidencia en código (`archivo:línea`) | Evidencia en tests (`archivo:línea`) |
|---|---|---|---|---|
| **4.1** | `LaunchRequest` limpia solo las filas `sessions` del usuario (si `sessions.resetOnLaunch` es `true`) y conserva `user_context.last_job_id`; `ResultIntent` sigue leyendo el resultado anterior tras reabrir el skill | **Cumplido** | `packages/alexa-skill/src/handlers/index.ts:106-113`<br>`packages/core/src/jobs/index.ts:313-321`<br>`packages/core/src/storage/sqlite-store.ts:407-410` | `packages/core/test/job-manager.test.ts:385-428,453-467`<br>`packages/alexa-skill/test/handlers.test.ts:240-249` |
| **4.2** | `NewConversationIntent` limpia `sessions` del usuario y `user_context.last_job_id` (sin borrar filas de `jobs`), responde localizado en ES/EN y mantiene la sesión de Alexa abierta (`shouldEndSession: false`) | **Cumplido** *(ver `m-02`)* | `packages/alexa-skill/src/handlers/index.ts:134-144`<br>`packages/alexa-skill/src/i18n.ts:8,28-29,52-53`<br>`packages/core/src/jobs/index.ts:327-332`<br>`packages/core/src/storage/sqlite-store.ts:469-478` | `packages/core/test/job-manager.test.ts:430-451`<br>`packages/alexa-skill/test/handlers.test.ts:134,155-182,251-261` |
| **4.3** | TTL (`sessions.ttlMs`): `0` desactiva expiración; si `> 0`, una sesión caducada (o con timestamp inválido) se borra e ignora de forma lazy al hacer `ask`, y una sesión válida refresca `updated_at`; sin timers en background | **Cumplido** | `packages/core/src/jobs/index.ts:856-883`<br>`packages/core/src/storage/sqlite-store.ts:366-387,413-418` | `packages/core/test/job-manager.test.ts:469-507`<br>`packages/core/test/storage.test.ts:127-139,156-168` |
| **4.4** | Aislamiento estricto entre usuarios (`user_id`) y preservación de `jobs` y `spoken_result` al limpiar sesiones o `last_job_id` | **Cumplido** | `packages/core/src/storage/sqlite-store.ts:407-418,469-478`<br>`packages/core/src/jobs/index.ts:885-899` | `packages/core/test/storage.test.ts:108-154`<br>`packages/core/test/job-manager.test.ts:448-450,509-520` |
| **4.5** | Configuración `sessions` validada con Zod (`resetOnLaunch: boolean` default `true`, `ttlMs: int 0..2592000000` default `0`) y documentada | **Cumplido** | `packages/core/src/config/index.ts:88-102,113`<br>`docs/SPEC-phase1.md:346-348`<br>`README.md:56,99` | `packages/core/test/config.test.ts:48-69` |

### 2.4 Verificaciones Transversales

| Categoría | Estado | Evidencia |
|---|---|---|
| **Invariantes de seguridad Fase 1** (`AskSdkAlexaVerifier`, `applicationId`, `allowedUserIds`, `localApi` loopback aislado, `confirm-write` bloqueado, `shell: false` en todos los `spawn`/`execFile`) | **Cumplido** | Sin cambios en `verifier.ts`, `policy/index.ts` ni `bridge-server/`; el nuevo `execFile` en `packages/drivers/src/opencode/version.ts:162-170` y el `spawn` en `packages/drivers/src/acp/handshake.ts:37-42` usan explícitamente `shell: false` y arrays de argumentos. |
| **Integridad del DAG** (`cli → bridge-server → {alexa-skill, drivers} → core`) | **Cumplido** | `core` solo importa `zod` y `node:*`; `alexa-skill` solo importa `@any-agent-alexa/core` y `ask-sdk-*`; `drivers` solo importa `@any-agent-alexa/core`, `zod` y `node:*`. |
| **Documentación** (`docs/SPEC-phase1.md`, `README.md`, `AGENTS.md`) | **Cumplido** *(ver `N-02`)* | `AGENTS.md` permanece intacto (`0` líneas modificadas en `main..HEAD`). `docs/SPEC-phase1.md` y `README.md` reflejan con precisión el modelo de un único slot `AMAZON.SearchQuery`, la matriz 1.x/2.x de OpenCode, el alcance del dialecto v2 y la semántica de sesiones. |
| **Strict YAGNI** (sin código de Fase 2/3/4) | **Cumplido** | No se han introducido drivers `codex`/`hermes`, PIN verbal, notificaciones externas, `alexa-mcp`, Relay/OAuth ni features de chat/UI de OpenCode 2.x. |

---

## 3. Auditoría de Honestidad de Tests

Se revisaron los tests añadidos/modificados en `main..HEAD` para comprobar que ejercitan las rutas reales y fallarían si se revirtiera el código de producción:

1. **Reglas del interaction model (`packages/alexa-skill/test/skill-package.test.ts:77-145`):**
   - Carga los JSON reales de `skill-package/interactionModels/custom/{es-ES,es-MX,en-US}.json`. Si se reintrodujera un array `"samples"` dentro de cualquier slot o un segundo slot junto a `AMAZON.SearchQuery`, los tests en las líneas `77-115` fallarían inmediatamente.
2. **Parser de agente y fallo cerrado de agentes deshabilitados (`packages/core/test/agent-hint.test.ts:11-92`, `packages/core/test/job-manager.test.ts:217-250`):**
   - Si `JobManager.parseAgentPrompt()` filtrara solo agentes habilitados (`agent.enabled === true`), el test `job-manager.test.ts:217-250` (`"Offline Agent, check the tests"`) devolvería `agentHint: undefined` y ejecutaría el agente por defecto `claude` (`startCalls === 1`), fallando en `expect(parsed).toEqual({ agentHint: "offline", ... })`, `expect(result.errorCode).toBe("AGENT_NOT_FOUND")` y `expect(startCalls).toBe(0)`.
3. **Enforcement de variables de entorno ACP en OpenCode 2.x (`packages/drivers/test/opencode-acp.test.ts:166-177`):**
   - El test pasa `env: { OPENCODE_CLIENT: "wrong", OPENCODE_ENABLE_QUESTION_TOOL: "true" }` y ejecuta el subproceso real `opencode-acp-mock.mjs`, que en las líneas `10-17` termina con `exit(2)` si `process.env.OPENCODE_CLIENT !== "acp"` o `process.env.OPENCODE_ENABLE_QUESTION_TOOL !== "false"`. Si en `opencode/index.ts:126-130` el spread `...(config.env ?? {})` se colocara después de las constantes obligatorias, el subproceso saldría con código 2 y el test fallaría.
4. **Fallback `session/load -32602` → `session/new` (`packages/drivers/test/opencode-acp.test.ts:80-92`):**
   - `opencode-acp-mock.mjs:98,105-113` anuncia `loadSession: true` y responde a `session/load` con JSON-RPC `-32602` y `data: { sessionId, cwd }`. Si se eliminara `isSessionInOtherFolder()` en `acp/index.ts:540`, la excepción abortaría el turno con `ACP_RPC_ERROR` y el test fallaría.
5. **Reset en `LaunchRequest`, `NewConversationIntent` y `sessions.ttlMs` (`packages/core/test/job-manager.test.ts:385-507`):**
   - Verifica `seenSessions` recibidos por el driver (`[undefined, undefined]` tras `startConversation`), preservación de `getResult()` tras `startConversation`, limpieza de `lastJobId` tras `newConversation`, y reemplazo de `"stale-session"` por `"fresh-session"` cuando `ttlMs: 1000` ha expirado frente al reloj inyectado `storeNow`.

---

## 4. Hallazgos Nuevos

### BLOQUEANTE

Ninguno.

### MAYOR

Ninguno.

### MENOR

#### `m-01` — `extractAgentHint`: falso positivo fuzzy en prompts sin agente que comienzan por palabras técnicas cercanas a un agente (`"code"` → `codex`, `"cloud"` → `claude`) y pérdida de `AMBIGUOUS_MATCH`
- **Ubicación:** `packages/core/src/router/agent-hint.ts:30-49,92-116,172-186`.
- **Evidencia:**
  1. Para spans de 1 token (`span === 1`), `matchAt()` invoca `matchSpokenEntity(entities, candidate)`, que acepta coincidencias fuzzy con distancia Damerau-Levenshtein `<= 2` cuando `maxLen >= 5` (`matching.ts:135`). `COMMON_WORDS` (`agent-hint.ts:30-49`) bloquea 18 palabras funcionales (`about`, `que`, `the`, `esto`, `eso`, `this`, `that`, `what`, `how`, `why`, `when`, `where`, `who`, `is`, `are`, `was`, `were`, `please`), pero sustantivos técnicos frecuentes al inicio de una consulta sin agente —como `"code"` / `"model"` / `"nodes"` / `"index"` (distancia 1–2 a `"codex"`) o `"cloud"` / `"clause"` (distancia 1–2 a `"claude"`)— hacen match fuzzy con el agente, consumen la primera palabra del prompt y enrutan la petición con el prompt truncado (p. ej. `"code coverage"` → `{ agentHint: "codex", prompt: "coverage" }`).
  2. Si dos agentes configurados comparten un alias o empatan en distancia al inicio del transcript (`matchSpokenEntity` devuelve `{ ok: false, errorCode: "AMBIGUOUS_MATCH" }` o `exactOrCompactMatch` detecta `ids.size > 1`), `matchAt()` devuelve `null` y `extractAgentHint()` retorna `{ prompt: original }` sin `agentHint`. Con ello, `JobManager.ask()` cae al agente activo/default en vez de devolver `AMBIGUOUS_MATCH`.
- **Impacto:** Bajo en frases naturales de voz que comienzan por el nombre del agente o por un verbo/interrogativo (`revisa`, `cuáles`, `what`, `check`), pero puede recortar la primera palabra si el usuario usa una carrier corta (`"ask {query}"` / `"check {query}"`) seguida directamente de `"code ..."` o `"cloud ..."`.
- **Recomendación (Fase 2):** Exigir en `extractAgentHint` que un match fuzzy de 1 token vaya seguido de un separador o conector post-agente (`,`, `que`, `to`, `for`) o restringir la distancia fuzzy en posición libre, y propagar `AMBIGUOUS_MATCH` cuando un alias exacto al inicio coincida con múltiples agentes.

#### `m-02` — `NewConversationIntent` limpia `last_job_id` sin cancelar un job que siga ejecutándose en background
- **Ubicación:** `packages/core/src/jobs/index.ts:160,327-332,637-644,749-751`.
- **Evidencia:** Cuando un job supera `syncBudgetMs` (`outcome: "pending"`) y continúa corriendo en background, invocar `NewConversationIntent` ejecuta `newConversation(userId)` (`jobs/index.ts:327-332`), que borra `sessions` y pone `user_context.last_job_id = NULL`, pero mantiene vivo el `ActiveRun` y la fila en `jobs` con `status = 'running'`. Si el usuario pregunta inmediatamente *"cómo va"* (`StatusIntent`), `getStatus()` lee `lastJobId === null` y responde que no hay ninguna tarea (`noJob`), mientras que una nueva petición `AskAgentIntent` al mismo agente es rechazada con `already_running` por `findActiveJob(userId, agentId)`.
- **Impacto:** Comportamiento acorde a la SPEC actual (§3.6.11 especifica que `newConversation` solo limpia `sessions` y `last_job_id`), pero puede sorprender al usuario si pide *"nueva conversación"* mientras una tarea lenta sigue activa. El usuario aún puede cancelarla con *"cancela la tarea"* (`CancelIntent` usa `findLatestActiveJob(userId)`).
- **Recomendación (Fase 2):** Valorar si `NewConversationIntent` debe cancelar también cualquier job activo del usuario o advertir si hay una tarea en curso.

#### `m-03` — Brecha de test en `handlers.test.ts` cuando `query` contiene únicamente el nombre del agente
- **Ubicación:** `packages/alexa-skill/src/handlers/index.ts:59-62` y `packages/alexa-skill/test/handlers.test.ts:280-293`.
- **Evidencia:** `handlers/index.ts:60-62` comprueba `if (parsed.prompt.trim() === "") return respond(input, strings.askEmpty, strings.askEmptyReprompt);` para cubrir el caso en que el usuario solo dice el nombre del agente (p. ej. `query = "Claude"` → `parsed = { agentHint: "claude", prompt: "" }`). Sin embargo, `handlers.test.ts:280-293` solo prueba el caso en que el slot `query` no está presente (`delete request.intent.slots["query"]`). Si se eliminaran las líneas `60-62` de `handlers/index.ts`, toda la suite `pnpm test` seguiría pasando.
- **Recomendación:** Añadir un caso en `handlers.test.ts` con `request.intent.slots["query"].value = "Claude"` verificando que no se invoca `gateway.ask` y que Alexa responde con `reprompt`.

### NIT

#### `N-01` — `doctor` ejecuta dos veces la selección/detección de OpenCode e imprime `selection.reason` duplicado
- **Ubicación:** `packages/cli/src/commands/doctor.ts:218,232-241` y `packages/drivers/src/opencode/index.ts:164,178,208`.
- **Evidencia:** En `checkDrivers()`, `doctor.ts` llama primero a `inspectOpenCodeConfig(agent.driverConfig)` y construye `selectionDetail = "binary=..., version=..., transport=...; ${inspection.reason}; "`. Acto seguido llama a `driver.healthcheck(agent.driverConfig)`, que vuelve a invocar `this.select(config)` (ejecutando `<opencodeBinary> --version` por segunda vez) y antepone de nuevo `${selection.reason}; ` en `result.detail`. En la salida real de `doctor` aparece duplicado:
  `[PASS] driver:opencode: binary=opencode, version=2.4.2, transport=acp; OpenCode 2.4.2 selected ACP (auto for OpenCode 2.x); OpenCode 2.4.2 selected ACP (auto for OpenCode 2.x); ACP initialize handshake succeeded`.

#### `N-02` — El bloque TypeScript de `BridgeGateway` en `docs/SPEC-phase1.md` §3.1 no lista los 3 métodos añadidos en §3.6.11 y §5.2
- **Ubicación:** `docs/SPEC-phase1.md:270-277` frente a `docs/SPEC-phase1.md:545-549,755-758` y `packages/core/src/contracts/index.ts:132-153`.
- **Evidencia:** Las secciones §3.6.11 y §5.2 de `docs/SPEC-phase1.md` documentan `parseAgentPrompt`, `startConversation` y `newConversation` en `BridgeGateway`, pero el snippet de interfaz en §3.1 (líneas 270–277) conserva solo los 5 métodos originales.

---

## 5. Reproducción Real: Build, Typecheck, Tests y `doctor`

Comandos ejecutados directamente en `/Users/mikel/orca/workspaces/any-agent-to-alexa/phase1-gaps` (macOS darwin, Node.js `v24.13.0`, pnpm `12.6.0`, sin bloqueo de loopback en el entorno):

### 5.1 `pnpm install --frozen-lockfile && pnpm clean && pnpm build && pnpm typecheck && pnpm test`

```text
Scope: all 6 workspace projects
Lockfile is up to date, resolution step is skipped
$ pnpm -r exec rm -rf dist *.tsbuildinfo
$ tsc -b
$ pnpm -r exec tsc --noEmit
$ vitest run

 ✓ packages/drivers/test/opencode.test.ts (12 tests) 360ms
 ✓ packages/drivers/test/generic-cli.test.ts (11 tests) 465ms
 ✓ packages/drivers/test/claude-code.test.ts (11 tests) 514ms
 ✓ packages/alexa-skill/test/handlers.test.ts (66 tests) 20ms
 ✓ packages/core/test/storage.test.ts (13 tests) 11ms
 ✓ packages/bridge-server/test/bridge-server.test.ts (13 tests) 164ms
 ✓ packages/cli/test/cli.test.ts (18 tests) 587ms
 ✓ packages/core/test/router.test.ts (13 tests) 8ms
 ✓ packages/core/test/config.test.ts (15 tests) 6ms
 ✓ packages/bridge-server/test/gateway.test.ts (3 tests) 5ms
 ✓ packages/cli/test/index.test.ts (3 tests) 6ms
 ✓ packages/alexa-skill/test/skill-package.test.ts (25 tests) 4ms
 ✓ packages/alexa-skill/test/verifier.test.ts (11 tests) 4ms
 ✓ packages/core/test/agent-hint.test.ts (9 tests) 4ms
 ✓ packages/drivers/test/registry.test.ts (5 tests) 3ms
 ✓ packages/core/test/policy.test.ts (4 tests) 3ms
 ✓ packages/drivers/test/opencode-version.test.ts (10 tests) 3ms
 ✓ packages/core/test/voice.test.ts (8 tests) 2ms
 ✓ packages/drivers/test/acp.test.ts (9 tests) 1884ms
 ✓ packages/drivers/test/opencode-acp.test.ts (13 tests) 1914ms
 ✓ packages/core/test/job-manager.test.ts (20 tests) 7390ms

 Test Files  21 passed (21)
      Tests  292 passed (292)
   Duration  7.71s
```

### 5.2 Ejecución real de `init` + `doctor` con agente `opencode` en directorio temporal

Se generó una configuración temporal con `--agent opencode` y se ejecutó `doctor` contra el binario local `/Users/mikel/.opencode/bin/opencode` (`opencode v2.4.2`), verificando la detección de versión `2.4.2`, selección automática de transporte `acp` y el handshake ACP `initialize` sin enviar prompts ni llamar a APIs de pago (directorio temporal eliminado tras la prueba):

```text
$ node packages/cli/dist/index.js doctor --config "$TMP_DIR/config.json"
[PASS] node-runtime: Node.js 24.13.0 with node:sqlite
[PASS] config: Valid config at .../config.json
[PASS] security:signature-bypass: Alexa signature verification is enforced
[PASS] security:allowlist: 1 allowed Alexa user id(s)
[PASS] security:local-api-loopback: Local API bound to loopback (127.0.0.1:3457)
[PASS] security:confirm-write: No enabled agent uses confirm-write
[PASS] sqlite: Database does not exist yet at .../bridge.db; it will be created on first start
[PASS] driver:opencode: binary=opencode, version=2.4.2, transport=acp; OpenCode 2.4.2 selected ACP (auto for OpenCode 2.x); OpenCode 2.4.2 selected ACP (auto for OpenCode 2.x); ACP initialize handshake succeeded
Doctor: OK
```

---

## 6. Riesgos Residuales No Bloqueantes (Producción / Fase 2)

1. **Requisito de binario `opencode` local incluso para servidores OpenCode 1.x remotos (`packages/drivers/src/opencode/selection.ts:78-100`, documentado en `README.md:267`):**
   - Como `selectOpenCodeTransport()` ejecuta siempre `<opencodeBinary> --version` en el host del bridge antes de seleccionar `http`, un despliegue del bridge en una máquina sin el binario `opencode` instalado localmente no puede conectarse a un servidor OpenCode 1.x remoto (`baseUrl`) a menos que instale un binario 1.x local (o un wrapper que imprima `1.18.31`). Está explícitamente documentado en `README.md:267`.
2. **Colisión por fuzzy matching de 1 token en `extractAgentHint` y pérdida de `AMBIGUOUS_MATCH` (`m-01`):**
   - Consultas sin agente que comiencen por una palabra en inglés/español a distancia Damerau-Levenshtein `<= 2` de un agente configurado (`"code"` → `codex`, `"cloud"` → `claude`) pueden ser interpretadas como `agentHint`.
3. **Interacción entre `NewConversationIntent` y jobs lentos aún en ejecución en background (`m-02`):**
   - `NewConversationIntent` desvincula `last_job_id` sin cancelar el job en vuelo; si el usuario vuelve a preguntar al mismo agente antes de que termine o se cancele, recibirá `already_running`.
4. **Riesgos menores heredados de Fase 1 (documentados en `docs/reviews/phase1-code-review-round2.md`):**
   - `packages/*/tsconfig.json` solo incluye `src/**/*.ts` (los archivos `test/*.test.ts` se transpilan en Vitest sin `tsc --noEmit`).
   - En `AcpDriver` (`packages/drivers/src/acp/index.ts:519,527`), `sessionCapabilities?.["resume"] === true` exige booleano `true` (si un agente ACP anuncia `resume: {}` como objeto, cae a `session/new`).

---

## 7. Skills consultadas

Todas las skills indicadas en la especificación se leyeron desde `/Users/mikel/dev/any-agent-to-alexa/.agents/skills/<skill>/SKILL.md` y se contrastaron directamente contra el diff `main..HEAD`:

| Skill (`SKILL.md`) | Dimensión validada | Qué se comprobó en el código | Resultado |
|---|---|---|---|
| **`acp`** | Protocolo ACP v1, dialecto OpenCode 2.x, env ACP, `session/load`, permisos y handshake | • Enforcement incondicional de `OPENCODE_CLIENT=acp` y `OPENCODE_ENABLE_QUESTION_TOOL=false` tras expandir `config.env` (`packages/drivers/src/opencode/index.ts:124-139`).<br>• Resolución de `cwd` absoluto (`resolve(input.cwd ?? process.cwd())`) y manejo de JSON-RPC `-32602` (`Invalid params`) con `error.data === { sessionId, cwd }` en `session/load`, cayendo a `session/new` sin emitir `error` ni `session_bound` de la sesión antigua (`packages/drivers/src/acp/index.ts:86-97,219,525-548`).<br>• Traducción de `session_info_update` con `_meta["opencode/retry"]` a `progress`, descarte seguro de notificaciones fuera de alcance (`opencode/session/child_update`, `opencode/compaction`), clasificación de errores/stopReasons de cuota (`OPENCODE_PROVIDER_LIMIT`) y modelo gratuito (`OPENCODE_FREE_MODEL_REFUSED`), y flujo `session/request_permission` en `read-only` vs `auto` (`acp/index.ts:316-418,569-629`).<br>• Handshake `initializeAcp()` acotado (`<= 5000 ms`) con limpieza de subproceso vía `terminateChild` (`packages/drivers/src/acp/handshake.ts:31-143`). | **Sin hallazgos nuevos** *(se mantiene la observación heredada de Fase 1 sobre `resume === true` en `acp/index.ts:519,527`)* |
| **`llm-risk-assess`** | Fronteras de confianza de voz (`LLM01`/`LLM05`), agencia y enrutamiento (`LLM06`), aislamiento de sesiones (`LLM02`), consumo acotado (`LLM10`) y fail-closed | • Ausencia total de shell en subprocesos nuevos: `execFile(binary, ["--version"], { shell: false, timeout, killSignal: "SIGKILL", maxBuffer: 64 * 1024 })` en `packages/drivers/src/opencode/version.ts:162-170` y `spawn(..., { shell: false })` en `packages/drivers/src/acp/handshake.ts:37-42`.<br>• Inclusión de agentes deshabilitados en `JobManager.parseAgentPrompt()` (`packages/core/src/jobs/index.ts:296-306`) para que el resolver falle cerrado (`AGENT_NOT_FOUND`) en vez de redirigir silenciosamente el prompt a otro agente activo.<br>• Evaluación de falsos positivos fuzzy de 1 token (`"code"` → `codex`, `"cloud"` → `claude`) y de alias ambiguos al inicio del transcript en `extractAgentHint` (`packages/core/src/router/agent-hint.ts:30-49,92-116,172-186`).<br>• Aislamiento por `user_id` en `clearSessionsForUser`, `clearUserSession` y `clearLastJob` (`packages/core/src/storage/sqlite-store.ts:407-418,469-478`) e interacción de `NewConversationIntent` con jobs aún activos en background (`jobs/index.ts:327-332`).<br>• Fallo cerrado ante versiones bajo floor/desconocidas y respuestas HTTP `200 text/html` o `401/403` en OpenCode (`packages/drivers/src/opencode/selection.ts:78-177`, `opencode/index.ts:201-223,295-301,342-349`). | **Hallazgos menores `m-01` y `m-02`** |
| **`typescript-advanced-types`** | Contratos públicos, uniones discriminadas, esquemas Zod y opciones estrictas (`exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`) | • Uniones discriminadas sin `any` ni aserciones inseguras en `VersionDetectionResult` (`packages/drivers/src/opencode/version.ts:24-35`) y `OpenCodeSelectionResult` (`packages/drivers/src/opencode/selection.ts:32-40`).<br>• Nuevos contratos `AgentHintParseResult`, `ConversationResetResult`, `SessionRecord` y métodos de `BridgeGateway` (`packages/core/src/contracts/index.ts:116-153,191-197`), comprobando su correspondencia con `docs/SPEC-phase1.md` §3.1.<br>• Esquemas Zod `SessionsConfigSchema` (`packages/core/src/config/index.ts:91-102`) y `OpenCodeConfigSchema` (`packages/drivers/src/opencode/index.ts:21-46`), y propagación condicional de propiedades opcionales bajo `exactOptionalPropertyTypes` (`packages/alexa-skill/src/handlers/index.ts:68`). | **Hallazgo NIT `N-02`** *(snippet `BridgeGateway` desactualizado en `docs/SPEC-phase1.md:270-277`)* |
| **`vitest`** | Honestidad, determinismo y aislamiento offline de los tests unitarios e integración | • Verificación de que cada test nuevo en las 21 suites (292 tests) falla si se revierte su fix correspondiente (reglas de `skill-package`, agente deshabilitado en `parseAgentPrompt`, override de env ACP en `opencode-acp-mock.mjs`, fallback `session/load -32602`, reset en `LaunchRequest`/`NewConversationIntent` y expiración lazy `ttlMs`).<br>• Uso de `describe.each` para los 3 locales (`skill-package.test.ts:41`, `handlers.test.ts:155`), relojes/runners inyectables (`opencode-version.test.ts`, `job-manager.test.ts`) y limpieza de servidores/procesos en `afterEach`.<br>• Cobertura de ramas en `handlers/index.ts:59-62` (detectando ausencia de test cuando `query` contiene únicamente el nombre del agente) y aserciones parciales `toContain` en `cli.test.ts:241-254` frente a la salida de `doctor`. | **Hallazgo menor `m-03` y NIT `N-01`** |
| **`monorepo-management`** | DAG de dependencias, exports ESM `NodeNext` y TypeScript Project References (`tsc -b`) | • Verificación de que `core` sigue dependiendo únicamente de `zod` y `node:*`, `alexa-skill` solo de `core` + `ask-sdk-*`, `drivers` solo de `core` + `zod`, y `cli` consume `inspectOpenCodeConfig` a través del barrel público `@any-agent-alexa/drivers` (`packages/drivers/src/index.ts:7-42`, `packages/cli/src/commands/doctor.ts:10`).<br>• Todos los imports internos usan extensión explícita `.js` requerida por `NodeNext`, y `pnpm clean && pnpm build && pnpm typecheck` compila limpiamente en orden topológico. | **Sin hallazgos** |
| **`fastify-best-practices`** | Servidor HTTP Fastify (`packages/bridge-server`) | • Se comprobó con `git diff main..HEAD -- packages/bridge-server/` que no existe ningún cambio en `packages/bridge-server/` en esta rama (la integración de #2, #3 y #4 ocurre entre `alexa-skill`, `core`, `drivers` y `cli`). | **No aplica** *(0 archivos modificados en `packages/bridge-server/`; sus 16 tests existentes pasan sin regresiones)* |

