# Phase 2 Gaps Code Review (PR #16, Issues #10–#15) — `any-agent-to-alexa`

**Rama revisada:** `Migueaali12/phase2-gaps-review` (HEAD `ac0511b`, fast-forward a PR #16 `Migueaali12/phase2-gaps` → `main`; 2 commits sobre `ac24700`: `cbd4c6f` + `ac0511b`; 38 archivos modificados, `+2443 / -300` líneas)  
**Referencias principales:** `docs/SPEC-phase2-gaps.md` (§1–§3), `docs/SPEC-phase2.md`, `docs/SPEC-phase1.md`, `AGENTS.md`, Issues `#10`–`#15`  
**Veredicto:** **`APPROVE`** *(0 bloqueantes, 0 mayores, 3 menores, 3 nits)*

> **Justificación del veredicto:** El PR #16 implementa de forma íntegra, limpia y sin regresiones los seis requisitos de `docs/SPEC-phase2-gaps.md` descubiertos en las pruebas con Echo real (`#10` locale `es-US`, `#11` `SwitchContextIntent` con `target: AMAZON.SearchQuery`, `#12` extracción y deduplicación de progreso por `toolCallId` en OpenCode 2.4.x ACP, `#13` `LaunchRequest` contextual y `sessions.resetOnLaunch = false` por defecto, `#14` guardrail fail-closed `read-only` en `AcpDriver` y warning de `doctor` para `requireMidRunPin` en OpenCode 2.x, y `#15` PIN verbal estricto de 4 dígitos). La suite completa compila con `tsc -b` / `tsc --noEmit` y pasa **30 suites y 562 tests** (`+98` tests sobre el baseline de 464) al 100% offline, incluyendo la resolución de los 3 timeouts iniciales de `hermes.test.ts` mediante el commit de alineación de tests `ac0511b`. No existe ningún hallazgo **`BLOQUEANTE`** ni **`MAYOR`**. Se documentan tres hallazgos **`MENOR`** (`m-01`..`m-03`) y tres **`NIT`** (`N-01`..`N-03`) como mejoras no bloqueantes de defensa en profundidad y ergonomía.

---

## 1. Resumen ejecutivo

- **Cumplimiento íntegro de `docs/SPEC-phase2-gaps.md` e Issues `#10`–`#15`:** Todos los contratos, esquemas Zod, parser de `targetHint`, extractor multi-forma ACP, guardrail `read-only` en `AcpDriver`, modelos de interacción (`es-ES`, `es-MX`, `es-US`, `en-US`), manifiesto `skill.json`, comandos CLI (`init`, `set-pin`, `doctor`) y fixtures han sido implementados conforme a la especificación.
- **Resolución verificada del fallo de CI en Hermes (`cbd4c6f` → `ac0511b`):** La verificación original del PR ejecutó solo `core`, `alexa-skill` y `bridge-server` (412 tests), omitiendo `drivers` y `cli`. En CI, 3 tests de `packages/drivers/test/hermes.test.ts` expiraron porque `hermes-mock.mjs` emite un `tool_call` con `kind: "execute"` (`"terminal: pytest -q"`) y el helper `input()` de ese test usaba por defecto `securityMode: "read-only"`, activando legítimamente el nuevo guardrail fail-closed de `#14`. El commit `ac0511b` modifica exclusivamente `packages/drivers/test/hermes.test.ts` (`+22 / -3` líneas), pasando `securityMode: "auto"` en los 3 tests de ejecución y añadiendo un cuarto test específico que verifica el bloqueo `needs_approval` de Hermes en modo `read-only`.
- **Integridad del DAG y cero dependencias nuevas:** Ningún `package.json` ni `pnpm-lock.yaml` ha cambiado respecto a `main`. Se mantiene estrictamente el DAG (`core` → sin imports de otros paquetes; `drivers` → solo `core`; `alexa-skill` → solo `core` y `ask-sdk-*`).
- **Seguridad fail-closed reforzada:** El nuevo guardrail en `AcpDriver` (`packages/drivers/src/acp/index.ts:225-240,652-665`) intercepta `tool_call` y `tool_call_update` de escritura/ejecución en modo `read-only` antes de emitir progreso, marca `settled = true`, mata el subproceso con `terminateChild(child)` y emite `needs_approval` para que `JobManager` falle el job con `READ_ONLY_WRITE_DENIED`. El formato de PIN (`PIN_FORMAT_REGEX = /^\d{4}$/`) es ahora 100% consistente entre backend, CLI y `AMAZON.FOUR_DIGIT_NUMBER`.
- **Hallazgos identificados (0 bloqueantes, 0 mayores):** 3 `MENOR` (`m-01`..`m-03`) y 3 `NIT` (`N-01`..`N-03`).

| Severidad | Cantidad | IDs |
|---|---:|---|
| **BLOQUEANTE** | **0** | *(ninguno)* |
| **MAYOR** | **0** | *(ninguno)* |
| **MENOR** | **3** | `m-01`, `m-02`, `m-03` |
| **NIT** | **3** | `N-01`, `N-02`, `N-03` |
| **Total** | **6** | |

---

## 2. Hallazgos detallados (ordenados por severidad)

### BLOQUEANTE

*No se ha encontrado ningún hallazgo bloqueante.*

---

### MAYOR

*No se ha encontrado ningún hallazgo mayor.*

---

### MENOR

#### `m-01` — `isWriteOrExecuteAcpTool()` en `AcpDriver` solo evalúa `effectiveKind` y `effectiveToolName`, pudiendo pasar por alto un `rawName` de escritura cuando `rawTitle` tiene formato `<prefijo>: <preview>`
- **Ubicación:** `packages/drivers/src/acp/index.ts:177-183,225-240,618-620,652-665`.
- **Evidencia:**
  En `extractAcpToolCallInfo()` (`acp/index.ts:177-179`), `toolName` se deriva dando prioridad al prefijo de `rawTitle` sobre `rawName` y `kind`:
  ```ts
  const normalizedTitle =
    rawTitle !== undefined ? normalizeAcpToolTitle(rawTitle) : undefined;
  let toolName = normalizedTitle?.toolName ?? rawName ?? kind;
  ```
  Posteriormente, el guardrail `read-only` (`acp/index.ts:652-655`) comprueba únicamente:
  ```ts
  if (
    input.securityMode === "read-only" &&
    isWriteOrExecuteAcpTool(effectiveKind, effectiveToolName)
  )
  ```
  Si un agente ACP (o servidor MCP conectado al agente) emite un `tool_call` donde `kind` está ausente o es `"other"`, `name` (`rawName`) es `"bash"` o `"write"`, pero `title` (`rawTitle`) es `"step: rm -rf build"` o `"task: update file"`, `normalizeAcpToolTitle(rawTitle)` extrae `toolName = "step"` (o `"task"`). Al quedar `effectiveToolName = "step"` y `effectiveKind = undefined` (u `"other"`), `isWriteOrExecuteAcpTool(effectiveKind, effectiveToolName)` devuelve `false` aunque `info.rawName` era explícitamente `"bash"` / `"write"`.
- **Impacto:** En OpenCode 2.4.x estándar no se reproduce porque OpenCode envía `kind: "execute"` / `"edit"` junto con `name: "shell"` / `"write"`. Sin embargo, ante agentes ACP personalizados o herramientas con títulos prefijados (`<etiqueta>: <detalle>`) que omitan `kind`, el guardrail `read-only` perdería la señal de `info.rawName` (`LLM06 Excessive Agency`).
- **Corrección concreta:**
  Persistir también `rawName?: string` en `toolCalls` (`effectiveRawName = info.rawName ?? previous?.rawName`) y pasar `effectiveRawName` a `isWriteOrExecuteAcpTool(effectiveKind, effectiveToolName, effectiveRawName)` para que devuelva `true` si **cualquiera** de `effectiveToolName` o `effectiveRawName` coincide con `ACP_WRITE_TOOL_NAME_PATTERN`.

#### `m-02` — `COMPOUND_TARGET_PATTERN` en `AgentWorkspaceResolver` puede dividir erróneamente alias no calificados que contengan las preposiciones `"en"`, `"in"` u `"on"` si una de las mitades no existe
- **Ubicación:** `packages/core/src/router/index.ts:52-53,162-192`.
- **Evidencia:**
  En `resolveTargetHints()` (`router/index.ts:162-192`), cuando `COMPOUND_TARGET_PATTERN` coincide con una cadena que contiene `\s(?:en|in|on)\s`:
  ```ts
  if (agentMatch.ok && workspaceMatch.ok) {
    return { ok: true, agentHint: left, workspaceHint: right };
  }
  if (!agentMatch.ok) {
    return {
      ok: false,
      errorCode:
        agentMatch.errorCode === "AMBIGUOUS_MATCH"
          ? "AMBIGUOUS_MATCH"
          : "AGENT_NOT_FOUND",
    };
  }
  ```
  El bloque devuelve inmediatamente un error (`AGENT_NOT_FOUND` o `WORKSPACE_NOT_FOUND`) sin comprobar antes si la frase completa `cleaned` coincide con un único workspace o agente (por ejemplo, un workspace con `displayName` o alias `"sign in"`, `"add on"`, `"log in"` o `"trabajo en casa"` cuando el usuario dice *"cambia a sign in"*). Nota: `docs/SPEC-phase2-gaps.md` §2.1.4 punto 2 especificaba *"If both resolve unambiguously, use both"* (cayendo a los pasos siguientes si no), mientras que la implementación retorna error temprano cuando una de las mitades falla salvo si ambas son válidas.
- **Impacto:** Permite devolver `WORKSPACE_NOT_FOUND` específico en *"Claude en nowhere"* (cubierto en `router.test.ts:324`), pero impide resolver un alias de workspace o agente compuesto que contenga las palabras separadas `en`, `in` u `on` cuando el usuario no antepone el calificador `"proyecto"` / `"agente"`.
- **Corrección concreta:**
  En `resolveTargetHints()`, si la rama compuesta (`compound !== null`) no logra resolver **ambos** (`agentMatch.ok && workspaceMatch.ok`), comprobar primero si `cleaned` completo coincide con algún agente o workspace en los pasos 3–5 antes de devolver el error `AGENT_NOT_FOUND` / `WORKSPACE_NOT_FOUND` de la partición compuesta.

#### `m-03` — `stripLeadingTargetFiller()` en `AgentWorkspaceResolver` puede consumir el nombre de un workspace o agente llamado `"la"` / `"en"` / `"in"` tras una preposición
- **Ubicación:** `packages/core/src/router/index.ts:50-51,61-63,156`.
- **Evidencia:**
  ```ts
  const LEADING_TARGET_FILLER =
    /^(?:(?:a|al|to|the|el|la|con|en|on|in)\s+)+/iu;
  ```
  El cuantificador `+` consume repetidamente todas las palabras iniciales que pertenezcan a ese conjunto mientras vayan seguidas de espacio, y solo deja la última palabra si toda la cadena son fillers. Si el usuario dice *"cambia a la oficina"* funciona (`"oficina"`), pero si un workspace tiene el alias `"la"` (p. ej. Los Ángeles) o `"en"` y Alexa incluye la preposición en el slot (`target = "a la"`), `stripLeadingTargetFiller("a la")` elimina `"a "` y deja `"la"`; en cambio, si dice `target = "a la api"` o `target = "en in box"`, consume tanto la preposición como el primer token del nombre (`"in"` en `"in box"`).
- **Impacto:** Caso borde menor en nombres de workspace que empiecen por token corto coincidente con artículo/preposición (`"in ..."`, `"on ..."`, `"la ..."`).
- **Corrección concreta:**
  Si la resolución con `cleaned` (`stripLeadingTargetFiller(normalized)`) devuelve `NOT_FOUND`, o antes de aplicar el strip múltiple, evaluar también `normalized` tras eliminar únicamente una preposición inicial (`^(?:a|al|to|con|en|on|in)\s+/iu`).

---

### NIT

- **`N-01` (`packages/cli/src/commands/doctor.ts:271` vs `packages/drivers/src/acp/index.ts:48-50,564-565`):** `AcpConfigSchema` mantiene `pauseOnWriteInConfirmMode` como alias retrocompatible de `requireMidRunPin`, pero `OpenCodeConfigSchema` solo declara `requireMidRunPin` y `doctor.ts:271` comprueba `agent.driverConfig["requireMidRunPin"] === true`. Es consistente con `OpenCodeConfigSchema`, aunque comprobar también `agent.driverConfig["pauseOnWriteInConfirmMode"] === true` cubriría configuraciones legacy.
- **`N-02` (`packages/drivers/src/acp/index.ts:670-686`):** En la condición de deduplicación de `tool_call_update`, las ramas `effectiveToolName === previous.toolName && previous.summary !== undefined && previous.summary !== "Running tool"` (líneas 676–678) están subsumidas por la rama inmediatamente posterior `previous.toolName !== undefined && previous.summary !== undefined && previous.summary !== "Running tool"` (líneas 679–681) siempre que `previous.toolName` esté definido. El comportamiento es correcto (garantiza que `tool_call_count` suba a lo sumo una vez por `toolCallId` tras tener nombre y resumen reales), pero la condición booleana puede simplificarse.
- **`N-03` (`README.md:5,20-40,178,333,361`):** El `README.md` se actualizó puntualmente en las líneas 56, 99, 229 y 231 para reflejar `es-US`, `target` en `SwitchContextIntent` y `sessions.resetOnLaunch = false`, pero varias secciones generales del documento siguen describiendo el estado de Fase 1 (por ejemplo, línea 178 *"22 test files, 356 tests"* frente a los 30 archivos / 562 tests actuales, o línea 333 *"confirm-write is blocked with POLICY_CONFIRM_WRITE_UNSUPPORTED_IN_PHASE1"*). Conviene actualizar el `README.md` globalmente en un PR de documentación.

---

## 3. Matriz de cumplimiento (`docs/SPEC-phase2-gaps.md` e Issues #10–#15)

| Issue / Sección SPEC | Requisito | Estado | Evidencia (`archivo:línea`) y notas |
|---|---|---|---|
| **Issue #10** (`SPEC` §1.1, §2.1.1, §2.3.2, §2.4.1) | Soporte first-class para locale `es-US`: `SupportedLocale`, `SupportedLocaleSchema`, `speechLanguage("es-US") === "es-US"`, `init --locale es-US`, `skill.json`, `interactionModels/custom/es-US.json`, `tests/fixtures/alexa/es-US.json`, sin regresión en `es-ES`/`es-MX`/`en-US` | **CUMPLIDO** | `packages/core/src/contracts/index.ts:60`, `packages/core/src/config/index.ts:8`, `packages/core/src/voice/messages.ts:58-73`, `packages/cli/src/commands/init.ts:23,139`, `packages/alexa-skill/skill-package/skill.json:27-37`, `packages/alexa-skill/skill-package/interactionModels/custom/es-US.json:1-95`, `tests/fixtures/alexa/es-US.json:1-510`. |
| **Issue #11** (`SPEC` §1.2, §2.1.4, §2.3.1, §2.3.2) | `SwitchContextIntent` con un único slot `target: AMAZON.SearchQuery` y carrier phrases válidas; `types: []` sin `AGENT_NAME`/`PROJECT_NAME` muertos; `SwitchContextInput.targetHint`; parser en `AgentWorkspaceResolver` (compuestos `<agent> en/in/on <workspace>`, prefijos explícitos de proyecto/agente, alias no calificados con prioridad exacta/compacta sobre difusa); soporte retrocompatible para slots legacy `agent`/`project` | **CUMPLIDO** | `packages/alexa-skill/skill-package/interactionModels/custom/{es-ES,es-MX,es-US,en-US}.json:16-27,92`, `packages/alexa-skill/src/handlers/index.ts:160-184`, `packages/core/src/contracts/index.ts:132-143`, `packages/core/src/router/index.ts:50-84,120-269`, `packages/core/src/jobs/index.ts:1403-1410`. |
| **Issue #12** (`SPEC` §1.3, §2.2.1) | Extracción multi-forma de metadata de herramientas en OpenCode 2.4.x ACP (top-level y anidada en `toolCall`, `rawInput`, `locations`); estado por `toolCallId`; incremento único de `tool_call_count` por llamada; transiciones `completed`/`failed`/`cancelled` no sobreescriben `lastToolName` con `"Running tool"`; narración localizada correcta | **CUMPLIDO** | `packages/drivers/src/acp/index.ts:126-223,408-416,614-694`. Verificado con la secuencia exacta de 3 eventos de OpenCode 2.4.3 en `packages/drivers/test/opencode-acp.test.ts:118-170`. |
| **Issue #13** (`SPEC` §1.4, §2.1.3, §2.1.5, §2.3.1, §2.3.2) | `sessions.resetOnLaunch` por defecto `false`; `JobManager.startConversation()` preserva sesiones si hay un job activo (`queued`/`running`/`needs_approval`) o aprobación pendiente incluso con `resetOnLaunch: true`; `LaunchRequest` habla el estado en vivo o reto de PIN cuando hay un job activo; utterances one-shot en `StatusIntent` y `ResultIntent` | **CUMPLIDO** | `packages/core/src/config/index.ts:154-166`, `packages/core/src/jobs/index.ts:941-959`, `packages/alexa-skill/src/handlers/index.ts:196-221`, `packages/alexa-skill/skill-package/interactionModels/custom/*.json:28-50`. |
| **Issue #14** (`SPEC` §1.5, §2.2.1.3, §2.2.2, §2.4.3) | Suficiencia del PIN pre-flight documentada en `OpenCodeConfigSchema.requireMidRunPin`; warning en `any-agent-alexa doctor` cuando `requireMidRunPin: true` se usa con OpenCode 2.x ACP (sin duplicar `selection.reason`); guardrail fail-closed en `AcpDriver` para `securityMode === "read-only"` que detecta tools de escritura/ejecución, termina el subproceso y emite `needs_approval` → `READ_ONLY_WRITE_DENIED` | **CUMPLIDO** | `packages/drivers/src/opencode/index.ts:46-53`, `packages/cli/src/commands/doctor.ts:260-279`, `packages/drivers/src/acp/index.ts:225-240,652-665`. Commit `ac0511b` alinea `packages/drivers/test/hermes.test.ts:138-228` y añade test específico de `read-only` en Hermes. |
| **Issue #15** (`SPEC` §1.6, §2.1.2, §2.3.2, §2.4.1, §2.4.2) | PIN verbal estricto de 4 dígitos ASCII (`PIN_FORMAT_REGEX = /^\d{4}$/`) en `hashPin`/`verifyPin`, `init --pin`, `set-pin`, `--help` del CLI y `AMAZON.FOUR_DIGIT_NUMBER` en los 4 modelos de interacción, sin referencias residuales a 4–8 dígitos | **CUMPLIDO** | `packages/core/src/policy/index.ts:6-7,56-58`, `packages/cli/src/commands/init.ts:168-171`, `packages/cli/src/commands/set-pin.ts:142-154`, `packages/cli/src/index.ts:67,114`. Búsqueda con `grep` confirma 0 referencias residuales a `4-8` / `{4,8}` en `packages/`. |
| **SPEC §1** | Decisiones arquitectónicas bloqueadas: DAG estricto, 0 nuevas dependencias runtime, `shell: false` en todos los spawns, auth fail-closed | **CUMPLIDO** | Ver sección 4 de este informe. |
| **SPEC §3** | Requisitos de verificación y tests offline en los 5 paquetes (`core`, `drivers`, `alexa-skill`, `bridge-server`, `cli`) | **CUMPLIDO** | 30 suites / 562 tests pasando 100% offline. |

---

## 4. Revisión de seguridad y arquitectura

### 4.1 Prevención de inyección de shell y aislamiento de subprocesos
- Ningún cambio en el PR modifica las llamadas a `child_process.spawn`. En `packages/drivers/src/acp/index.ts:330,379` se mantiene `shell: false` con arrays de argumentos explícitos.
- Los valores capturados por el nuevo slot abierto `target` (`AMAZON.SearchQuery`) en `SwitchContextIntent` solo se usan en memoria dentro de `AgentWorkspaceResolver` (`normalizeSpokenTerm` + `damerauLevenshtein`) para seleccionar un `agentId` / `workspaceId` previamente definido en `config.json`; nunca se interpolan en comandos ni rutas de sistema de archivos.

### 4.2 Guardrail Fail-Closed `read-only` en `AcpDriver` y terminación de subprocesos (Issue #14)
- **Mecanismo:** Cuando `input.securityMode === "read-only"` y llega un `session/update` de tipo `tool_call` o `tool_call_update` cuyo `effectiveKind` (`edit`, `write`, `delete`, `move`, `execute`) o `effectiveToolName` (`write`, `edit`, `patch`, `multi_edit`, `apply_diff`, `create_file`, `delete`, `remove`, `move`, `rename`, `shell`, `bash`, `sh`, `zsh`, `cmd`, `powershell`, `pwsh`, `terminal`, `exec`, `run_command`) es de escritura o ejecución (`packages/drivers/src/acp/index.ts:225-240,652-665`):
  1. Emite `{ type: "needs_approval", approvalId: info.toolCallId ?? "acp-readonly-violation", summary: effectiveSummary }` **antes** de emitir cualquier evento `progress`.
  2. Marca inmediatamente `settled = true` (bloqueando cualquier evento posterior o `ACP_EXIT_*` en el manejador `close` del proceso hijo, `acp/index.ts:773`).
  3. Invoca `void terminateChild(child)` (`SIGTERM` → `SIGKILL`) para abortar el subproceso ACP inmediatamente.
  4. En `JobManager` (`packages/core/src/jobs/index.ts:1142-1158`), al recibir `needs_approval` con `securityMode === "read-only"`, rechaza la aprobación y falla el job con `READ_ONLY_WRITE_DENIED`, despertando al waiter síncrono de Alexa sin esperar al timeout del turno.
- **Alcance y no regresión en flujos legítimos:**
  - En modo `read-only`, herramientas de solo lectura (`kind: "read"`, `"search"`, `"think"`, `"fetch"`) pasan sin disparar el guardrail (verificado en `packages/drivers/test/acp.test.ts:46-73` y `packages/drivers/test/opencode-acp.test.ts:194-235`).
  - En modos `confirm-write` (tras aprobar el PIN pre-flight) y `auto`, la condición `input.securityMode === "read-only"` es `false`, por lo que las herramientas de escritura/terminal se ejecutan con normalidad (verificado en `packages/drivers/test/opencode-acp.test.ts:118-170` y `packages/drivers/test/hermes.test.ts:137-156`).
- **Auditoría del commit `ac0511b` (`test(drivers): align Hermes ACP tests with read-only guard`):**
  - Se inspeccionó `git diff cbd4c6f..ac0511b`: modifica **únicamente** `packages/drivers/test/hermes.test.ts`.
  - El mock `packages/drivers/test/fixtures/hermes-mock.mjs:54-59` siempre envía al inicio de `session/prompt` un `tool_call` con `title: "terminal: pytest -q"` y `kind: "execute"`.
  - Con el nuevo guardrail `#14`, ejecutar `HermesDriver` en modo `read-only` (el default del helper `input()` en `hermes.test.ts:42`) detenía el proceso antes de recibir el mensaje final, provocando los 3 timeouts en CI.
  - `ac0511b` pasa explícitamente `securityMode: "auto"` en los 3 tests que prueban finalización/errores de proveedor y añade el test `"fails closed on execute tool calls in read-only mode"` (`hermes.test.ts:158-175`), confirmando que el comportamiento `read-only` en Hermes es intencional y está cubierto.

### 4.3 Manejo de PIN verbal de 4 dígitos y Admin API
- `PIN_FORMAT_REGEX = /^\d{4}$/` se valida antes de `scryptSync` tanto en `hashPin` como en `verifyPin` (`packages/core/src/policy/index.ts:7,56,72`), además de en `runInit` (`packages/cli/src/commands/init.ts:168`) y `runSetPin` (`packages/cli/src/commands/set-pin.ts:151`).
- El PIN en texto claro nunca se escribe en `config.json`, SQLite ni `audit_logs`.
- La Admin API loopback (`/api/approvals` y `/api/approvals/:id/resolve`) permanece intacta, aislada en `localApp` y con la validación de expiración `approval.expiresAt` preservada (`packages/core/src/jobs/index.ts:674-701`).

### 4.4 Integridad del DAG y fronteras de paquetes
- `@any-agent-alexa/core` no importa de `drivers`, `alexa-skill`, `bridge-server` ni `cli`.
- `@any-agent-alexa/drivers` solo importa de `@any-agent-alexa/core`, `zod` y módulos nativos `node:*`.
- `@any-agent-alexa/alexa-skill` solo importa de `@any-agent-alexa/core` y `ask-sdk-*`; toda la resolución de `targetHint` y el estado de `LaunchRequest` se delegan a `BridgeGateway` (`gateway.switchContext`, `gateway.startConversation`, `gateway.getStatus`).

---

## 5. Auditoría de honestidad de los tests ("Tests que mienten")

Se auditó cada test nuevo o modificado en `git diff main...HEAD` para verificar que ejercita código real y que fallaría si se revirtiera el cambio de producción correspondiente:

1. **Locale `es-US` en contratos, voz, modelos, handlers y CLI (`packages/core/test/config.test.ts:124-130`, `packages/core/test/voice.test.ts:357-370`, `packages/alexa-skill/test/skill-package.test.ts:25-48`, `packages/alexa-skill/test/handlers.test.ts:197`, `packages/cli/test/cli.test.ts:265-285`):**
   - `config.test.ts:125` ejecuta `SupportedLocaleSchema.parse("es-US")` y `speechLanguage("es-US")` (`"es-US"`). Si se revirtiera `SupportedLocaleSchema` o la rama `if (normalized === "es-us")` en `messages.ts:62-64`, `SupportedLocaleSchema.parse("es-US")` lanzaría `ZodError` y `speechLanguage("es-US")` devolvería `"es-ES"`, haciendo fallar el test.
   - `skill-package.test.ts:46` y `handlers.test.ts:197` iteran con `describe.each(["es-ES", "es-MX", "es-US", "en-US"])` cargando los ficheros JSON reales de `skill-package/interactionModels/custom/es-US.json` y `tests/fixtures/alexa/es-US.json`. Si faltara cualquiera de los archivos o `es-US` en `skill.json`, los tests fallarían con `ENOENT` o discrepancia de array.
2. **Resolución de `targetHint` en `AgentWorkspaceResolver` y `SwitchContextIntent` (`packages/core/test/router.test.ts:208-344`, `packages/alexa-skill/test/handlers.test.ts:360-397`, `packages/alexa-skill/test/skill-package.test.ts:88-154`):**
   - `router.test.ts:274-300` prueba 15 combinaciones reales (`"claude"`, `"open code"`, `"lab"`, `"remoto"`, `"escritura"`, `"proyecto lab"`, `"el proyecto remoto"`, `"project backend"`, `"workspace api"`, `"agente claude"`, `"el agente hermes"`, `"agent codex"`, `"Claude en lab"`, `"OpenCode en el proyecto remoto"`, `"Claude in backend"`) contra una instancia real de `AgentWorkspaceResolver` y `SqliteStore(":memory:")`, además de 5 casos de fallo cerrado (`AMBIGUOUS_MATCH` cuando `"backend"` es alias tanto de `codex` como del workspace `backend`, `AGENT_NOT_FOUND`, `WORKSPACE_NOT_FOUND`). Si se eliminara `resolveTargetHints()` en `router/index.ts`, todas las llamadas con `targetHint` caerían al fallback sin contexto y fallarían con `AGENT_NOT_SPECIFIED`.
   - `handlers.test.ts:360-376` invoca el skill real con el fixture `switchContext` (que ahora envía `slots.target.value`) y verifica que `gateway.switchContext` recibe `targetHint` sin `agentHint` ni `workspaceHint`.
3. **Secuencia real de OpenCode 2.4.3 ACP y deduplicación por `toolCallId` (`packages/drivers/test/opencode-acp.test.ts:118-170`):**
   - `opencode-acp-mock.mjs:182-220` emite por stdio los 3 eventos JSON-RPC exactos capturados en el dispositivo real (`tool_call` `pending` con `name: "shell", title: "shell", kind: "execute", locations: [...]`, seguido de `tool_call_update` `in_progress` con `title: "ls -la"`, seguido de `tool_call_update` `completed` sin `title`/`kind`/`name`).
   - El test verifica tanto a nivel de driver (`expect(progress).toHaveLength(1)`, `toolName: "shell"`) como integrado con `JobManager` + `SqliteStore` (`expect(job?.toolCallCount).toBe(1)`, `expect(job?.lastToolName).toBe("shell")`) y con `formatToolProgressSpeech` en inglés y español (`"ejecutando un comando en la terminal"`, `not.toContain("Running tool")`). Si se revirtiera el mapa `toolCalls` o la supresión del `completed` en `acp/index.ts:638-686`, `toolCallCount` valdría `3` y `lastToolName` quedaría en `null`, haciendo fallar las aserciones.
4. **Guardrail `read-only` en `AcpDriver`, `OpenCodeDriver` 2.x y `HermesDriver` (`packages/drivers/test/acp.test.ts:90-108`, `packages/drivers/test/opencode-acp.test.ts:172-192`, `packages/drivers/test/hermes.test.ts:158-175`):**
   - Los mocks emiten un `tool_call` de tipo `edit` o `execute` **sin** enviar `session/request_permission` y sin responder al `session/prompt`.
   - En `opencode-acp.test.ts:172-192`, `manager.ask()` se ejecuta en modo `read-only` y verifica `result.outcome === "error"`, `result.errorCode === "READ_ONLY_WRITE_DENIED"` y `job?.status === "failed"`. Si `AcpDriver` no interceptara el `tool_call` ni terminara el subproceso emitiendo `needs_approval`, el subproceso mock quedaría colgado esperando y el test fallaría por timeout o con `outcome: "pending"`.
5. **`LaunchRequest` contextual y protección de `startConversation()` (`packages/core/test/job-manager.test.ts:490-554`, `packages/alexa-skill/test/handlers.test.ts:293-346`):**
   - `job-manager.test.ts:490-501` verifica que con la configuración por defecto (`resetOnLaunch: false`), `startConversation("u1")` devuelve `sessionsCleared: 0` y conserva `"kept-session"`.
   - `job-manager.test.ts:519-537` configura explícitamente `sessions: { resetOnLaunch: true }`, inserta un job en estado `"running"` o `"needs_approval"`, llama a `startConversation("u1")` y comprueba que `sessionsCleared === 0` y la sesión sobrevive en SQLite; mientras que en las líneas 539–554 inserta un job `"completed"` y verifica que entonces sí limpia la sesión (`sessionsCleared === 1`).
   - `handlers.test.ts:293-346` comprueba que `LaunchRequest` habla el estado en vivo cuando `getStatus` devuelve `running` o `needs_approval`, y habla `dialogStrings(locale).welcome` cuando no hay job o está `completed`.
6. **Validación estricta de PIN de 4 dígitos y warning de `doctor` (`packages/core/test/policy.test.ts:80-98,123-132`, `packages/cli/test/cli.test.ts:287-305,348-360,427-442`):**
   - `policy.test.ts` y `cli.test.ts` prueban explícitamente que `"12345"` y `"12345678"` (que antes eran válidos con `/^\d{4,8}$/`) ahora son rechazados por `PIN_FORMAT_REGEX`, `hashPin`, `verifyPin`, `runInit` y `runSetPin`.
   - `cli.test.ts:427-442` ejecuta `diagnose()` contra `opencode-acp-mock.mjs` con `requireMidRunPin: true` y verifica `check?.status === "warn"` y que `check?.detail` contiene `"WARN: OpenCode 2.x ACP"`. Además, `cli.test.ts:424` verifica `expect(check?.detail.match(/selected ACP/g)).toHaveLength(1)`, garantizando que no se duplica `selection.reason`.

---

## 6. Evidencia de verificación (ejecutada independientemente)

### 6.1 Estado del repositorio y diff inspeccionado
```text
$ git status
On branch Migueaali12/phase2-gaps-review
nothing to commit, working tree clean

$ git log --oneline -n 5
ac0511b test(drivers): align Hermes ACP tests with read-only guard
cbd4c6f feat: close Phase 2 real-device gaps (#10-#15)
ac24700 Merge pull request #9 from Migueaali12/Migueaali12/phase2-implementation
adbf676 docs(review): add Phase 2 independent code and security review
7396d6b fix(bridge): reject expired approvals and strict limits; add http agent alias

$ git diff --stat main...HEAD
 38 files changed, 2443 insertions(+), 300 deletions(-)

$ git diff --stat cbd4c6f..HEAD
 packages/drivers/test/hermes.test.ts | 25 ++++++++++++++++++++++---
 1 file changed, 22 insertions(+), 3 deletions(-)
```

### 6.2 Build, Typecheck y Suite completa de Tests
Ejecutado en `/Users/mikel/orca/workspaces/any-agent-to-alexa/phase2-gaps-review`:

```text
$ pnpm clean && pnpm build && pnpm typecheck && pnpm test
$ pnpm -r exec rm -rf dist *.tsbuildinfo
$ tsc -b
$ pnpm -r exec tsc --noEmit
$ vitest run

 ✓ packages/drivers/test/claude-code.test.ts (11 tests) 521ms
 ✓ packages/drivers/test/hermes.test.ts (14 tests) 632ms
 ✓ packages/cli/test/cli.test.ts (29 tests) 900ms
 ✓ packages/drivers/test/opencode.test.ts (15 tests) 520ms
 ✓ packages/drivers/test/generic-cli.test.ts (11 tests) 443ms
 ✓ packages/drivers/test/http-agent.test.ts (8 tests) 379ms
 ✓ packages/core/test/voice-phase2.test.ts (16 tests) 307ms
 ✓ packages/core/test/policy.test.ts (10 tests) 354ms
 ✓ packages/core/test/job-approvals.test.ts (16 tests) 1952ms
 ✓ packages/alexa-skill/test/progressive.test.ts (14 tests) 289ms
 ✓ packages/drivers/test/opencode-acp.test.ts (17 tests) 2029ms
 ✓ packages/drivers/test/codex.test.ts (12 tests) 288ms
 ✓ packages/alexa-skill/test/handlers.test.ts (108 tests) 47ms
 ✓ packages/bridge-server/test/approvals.test.ts (7 tests) 272ms
 ✓ packages/core/test/router.test.ts (30 tests) 23ms
 ✓ packages/drivers/test/acp.test.ts (14 tests) 2290ms
 ✓ packages/bridge-server/test/bridge-server.test.ts (13 tests) 168ms
 ✓ packages/core/test/security-store.test.ts (7 tests) 19ms
 ✓ packages/core/test/voice.test.ts (65 tests) 12ms
 ✓ packages/core/test/storage.test.ts (13 tests) 22ms
 ✓ packages/alexa-skill/test/skill-package.test.ts (37 tests) 6ms
 ✓ packages/core/test/config.test.ts (20 tests) 15ms
 ✓ packages/cli/test/index.test.ts (3 tests) 9ms
 ✓ packages/bridge-server/test/gateway.test.ts (3 tests) 6ms
 ✓ packages/core/test/agent-hint.test.ts (9 tests) 4ms
 ✓ packages/alexa-skill/test/verifier.test.ts (11 tests) 4ms
 ✓ packages/drivers/test/opencode-version.test.ts (10 tests) 3ms
 ✓ packages/drivers/test/registry.test.ts (5 tests) 3ms
 ✓ packages/alexa-skill/test/i18n.test.ts (10 tests) 2ms
 ✓ packages/core/test/job-manager.test.ts (24 tests) 7372ms

 Test Files  30 passed (30)
      Tests  562 passed (562)
   Duration  7.70s
```

### 6.3 Ejecución individual por paquete (incluyendo `drivers` y `cli`, omitidos en la descripción original del PR)
```text
$ pnpm exec vitest run packages/drivers/test
 Test Files  10 passed (10) | Tests  117 passed (117) | Duration 2.66s

$ pnpm exec vitest run packages/core/test
 Test Files  10 passed (10) | Tests  210 passed (210) | Duration 7.70s

$ pnpm exec vitest run packages/alexa-skill/test
 Test Files  5 passed (5)   | Tests  180 passed (180) | Duration 590ms

$ pnpm exec vitest run packages/cli/test
 Test Files  2 passed (2)   | Tests  32 passed (32)   | Duration 1.32s

$ pnpm exec vitest run packages/bridge-server/test
 Test Files  3 passed (3)   | Tests  23 passed (23)   | Duration 573ms
```
*(Suma total verificada: `117 + 210 + 180 + 32 + 23 = 562` tests en `30` archivos).*

### 6.4 Prueba E2E CLI (`init --locale es-US --pin 1234`, `set-pin` rechazo de 5 dígitos y aceptación de 4 dígitos, `doctor`) con `$HOME` aislado
1. `HOME="$FAKE_HOME" node packages/cli/dist/index.js init --non-interactive --config "$TMP_E2E/cfg/config.json" --app-id amzn1.ask.skill.test --user-id amzn1.ask.account.test --agent generic-cli --locale es-US --pin 1234` → **exit `0`** (`config.json` con `0600` y `skill-package/` incluyendo `es-US.json`).
2. `HOME="$FAKE_HOME" node packages/cli/dist/index.js set-pin --config "$TMP_E2E/cfg/config.json" --pin 12345` → **exit `1`** (`Invalid PIN: expected 4 ASCII digits.`).
3. `HOME="$FAKE_HOME" node packages/cli/dist/index.js set-pin --config "$TMP_E2E/cfg/config.json" --pin 5678` → **exit `0`** (`Verbal PIN saved to .../config.json (mode 0600).`).
4. `HOME="$FAKE_HOME" node packages/cli/dist/index.js doctor --config "$TMP_E2E/cfg/config.json" --json` → **exit `0`**, `"ok": true`, 8/8 checks en `"pass"`.
5. `$FAKE_HOME` permaneció completamente vacío (`0` archivos creados).

---

## 7. Análisis de huecos de test

Todos los casos de prueba requeridos por `docs/SPEC-phase2-gaps.md` §3 están implementados y tienen aserciones fuertes. Como cobertura complementaria para futuros commits se sugiere:

1. **Títulos con formato `<prefijo>: <preview>` sobre herramientas de escritura en `AcpDriver` (`m-01`):** Añadir un caso en `packages/drivers/test/acp.test.ts` donde un `tool_call` en modo `read-only` tenga `name: "bash"`, `title: "step: rm -rf /tmp/x"` y sin campo `kind`, verificando que el guardrail `read-only` sigue disparando `needs_approval`.
2. **Transición `tool_call` vacío → `tool_call_update` con metadata real en `AcpDriver`:** En `packages/drivers/test/opencode-acp.test.ts`, añadir un caso donde el primer `tool_call` llegue sin `name`/`title`/`kind` (solo `toolCallId: "call_bare"`) y el siguiente `tool_call_update` (`in_progress`) aporte `name: "grep", title: "grep: foo"`, comprobando que `progress` se actualiza con `toolName: "grep"` manteniendo `toolCallCount === 1`.
3. **Job en estado `queued` con `sessions.resetOnLaunch: true`:** `packages/core/test/job-manager.test.ts:519` parametrizó `it.each(["running", "needs_approval"])`; añadir `"queued"` al array de `it.each` y en `packages/alexa-skill/test/handlers.test.ts` para cubrir los tres estados no terminales de forma explícita.

---

## 8. Preguntas abiertas y supuestos

1. **Interacción entre `LaunchRequest` contextual y resultados recién terminados (`Issue #13`):** Tal como especifica `docs/SPEC-phase2-gaps.md` §1.4 y §2.3.1, `LaunchRequest` habla `status.speechText` cuando el último job está en `queued`, `running` o `needs_approval`, y habla `strings.welcome` cuando el último job ya está en `completed` (manteniendo `lastJobId` intacto para que el usuario pueda pedir *"léeme el resultado"*). Se asume que este comportamiento es el deseado frente a leer automáticamente un resultado completado hace horas al abrir la skill.
2. **Utterances one-shot en Alexa (`Issue #13`):** Los nuevos samples añadidos a `StatusIntent` (*"cómo va mi tarea"*, *"qué pasó con la tarea"*) y `ResultIntent` (*"el resultado"*, *"qué respondió"*, *"qué dijo"*) están diseñados para encajar detrás de los conectores one-shot estándar de Alexa (*"Alexa, pide a mi agente el resultado"*, *"Alexa, pregúntale a mi agente qué pasó con la tarea"*), ya que Alexa prohíbe incluir el `invocationName` literal dentro de los `samples` de un intent.

---

## 9. Resolución post-review

Los 3 hallazgos menores y los 3 nits se corrigieron en el commit `f0178f4` (`fix: address Phase 2 gaps review findings`). El veredicto de este informe se mantiene; esta sección documenta la resolución, no una nueva revisión independiente.

| Hallazgo | Resolución | Evidencia |
|---|---|---|
| `m-01` | `AcpDriver` persiste `rawName` en el estado por `toolCallId` y el guard `read-only` comprueba tanto `effectiveToolName` como `effectiveRawName`. | `packages/drivers/src/acp/index.ts`; test `fails closed when only rawName identifies a write tool` en `packages/drivers/test/acp.test.ts`. |
| `m-02` | El parser compuesto guarda el error de la partición y prueba primero el alias completo en los pasos de workspace/agent/no calificado; solo devuelve el error compuesto si no hay resolución completa. | `packages/core/src/router/index.ts`; caso `"trabajo en casa"` en `packages/core/test/router.test.ts`. |
| `m-03` | Si el strip múltiple de fillers deja el target vacío o falla, se reintenta con un único prefijo/preposición inicial. | `packages/core/src/router/index.ts`; caso `"a la"` (workspace alias `"la"`) en `packages/core/test/router.test.ts`. |
| `N-01` | `OpenCodeConfigSchema` acepta el alias legacy `pauseOnWriteInConfirmMode` y `doctor` emite el warning para ambos flags. | `packages/drivers/src/opencode/index.ts`, `packages/cli/src/commands/doctor.ts`; test del alias legacy en `packages/cli/test/cli.test.ts`. |
| `N-02` | Condición de deduplicación ACP simplificada conservando el comportamiento (resumen estable + misma herramienta o herramienta previa conocida). | `packages/drivers/src/acp/index.ts`. |
| `N-03` | README actualizado a Phase 2: estado, drivers, PIN de 4 dígitos, 30 archivos / 566 tests, CI, docs versionadas y roadmap. | `README.md`. |

**Verificación post-review:** `pnpm build` ✅, `pnpm typecheck` ✅, `pnpm test` ✅ → **30 archivos / 566 tests** (562 del PR + 4 tests nuevos de regresión).
