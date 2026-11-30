# Voice i18n & Multi-Language Catalog Refactor Code Review — `any-agent-to-alexa`

**Rama / estado revisado:** `main` (working tree sin commitear: 6 archivos modificados y 4 archivos nuevos no rastreados)  
**Fuentes de verdad:** `docs/SPEC-voice-i18n.md` (§1–§8), `AGENTS.md`, `docs/SPEC-phase1.md`  
**Veredicto:** **`APPROVE`**

---

## 1. Resumen ejecutivo

Se ha realizado una revisión de código independiente y adversarial de la implementación del refactor de internacionalización de voz (`voice i18n`) frente a `docs/SPEC-voice-i18n.md`, `AGENTS.md` y `docs/SPEC-phase1.md`.

La implementación cumple todos los requisitos arquitectónicos y funcionales de `docs/SPEC-voice-i18n.md` (§2–§8):
- **Unificación en `@any-agent-alexa/core` preservando el DAG:** Todos los textos hablados (`messages`: 32 claves, `formatter`: 3 claves, `dialog`: 16 claves) viven ahora en `packages/core/src/voice/locales/{en,es}.json` con paridad exacta byte a byte respecto a las cadenas previas (incluido `switchEmptyReprompt`). `@any-agent-alexa/core` mantiene cero dependencias hacia `alexa-skill`, `drivers`, `bridge-server` o `cli`, y `packages/alexa-skill/src/i18n.ts` delega limpiamente `stringsForLocale(locale)` en `dialogStrings(locale)`.
- **Tipado derivado del catálogo de referencia y validación estricta con Zod:** `MessageKey`, `FormatterKey` y `DialogKey` se derivan en tiempo de compilación mediante `keyof typeof enJson.<namespace>` usando importación ESM estándar (`with { type: "json" }`) bajo `NodeNext`. `VoiceLocaleCatalogSchema` y `PartialVoiceLocaleCatalogSchema` usan `.strict()` en todos los niveles, bloqueando claves desconocidas y vectores de prototype pollution (`__proto__`, `constructor`).
- **Resolución jerárquica BCP-47 y extensibilidad en runtime:** `resolveVoiceCatalog(locale)` normaliza separadores (`_` → `-`), espacios y mayúsculas, y resuelve `exacto → subtag de idioma primario → fallback "en"` sin lanzar excepciones ante idiomas desconocidos o cadenas vacías. `registerVoiceLocale(locale, partialCatalog)` fusiona overrides parciales sobre el idioma base (o `"en"` si el idioma base no existe) y valida la completitud antes de guardar en el registro.
- **Build, empaquetado y suite de tests:** `pnpm clean && pnpm build && pnpm typecheck && pnpm test` pasa al 100% con **22 archivos de test y 334 tests en verde** (+1 archivo y +42 tests nuevos frente a la línea base de 21 archivos y 292 tests). `tsc -b` copia `en.json` y `es.json` a `packages/core/dist/voice/locales/`, cubiertos por `"files": ["dist"]` en `packages/core/package.json`.

**Justificación del veredicto (`APPROVE`):** No existen hallazgos bloqueantes (`B-xx`) ni mayores (`M-xx`) de corrección, seguridad o conformidad con la especificación. Se identifican **3 hallazgos menores** (`m-01`..`m-03`) sobre casos límite de sustitución de placeholders con `$`, validación/inmutabilidad en `registerVoiceLocale` y aislamiento del registro global entre tests, más **3 NITs** (`N-01`..`N-03`), todos ellos no bloqueantes y fácilmente abordables como endurecimiento incremental antes o al inicio de la Fase 2.

### Tabla de recuento de hallazgos por severidad

| Severidad | Cantidad | IDs |
|---|---:|---|
| **BLOQUEANTE** | 0 | — |
| **MAYOR** | 0 | — |
| **MENOR** | 3 | `m-01`, `m-02`, `m-03` |
| **NIT** | 3 | `N-01`, `N-02`, `N-03` |
| **Total** | **6** | |

---

## 2. Matriz de conformidad con `docs/SPEC-voice-i18n.md` (§2–§8)

| Sección / Criterio de `SPEC-voice-i18n.md` | Estado | Evidencia (`archivo:línea`) |
|---|---|---|
| **§2.1 Catálogo JSON único por idioma en `@any-agent-alexa/core`** (`messages`, `formatter`, `dialog`) preservando el DAG (`alexa-skill ──▶ core`) | **Cumplido** | `packages/core/src/voice/locales/en.json:1-59`<br>`packages/core/src/voice/locales/es.json:1-59`<br>`packages/core/package.json:18-20`<br>`packages/alexa-skill/src/i18n.ts:1-12` |
| **§2.2 Registro tipado (`Map`) + API pública en runtime** (`registerVoiceLocale`, `resolveVoiceCatalog`, `getRegisteredLocales`) | **Cumplido** | `packages/core/src/voice/catalog.ts:88,123-187`<br>`packages/core/src/voice/index.ts:5-21`<br>`packages/core/src/index.ts:10` |
| **§2.3 Resolución jerárquica de locale** (`normalizeLocaleTag` → exacto → `primaryLanguageSubtag` → `DEFAULT_FALLBACK_LOCALE = "en"`) y deep-merge de overrides parciales | **Cumplido** | `packages/core/src/voice/catalog.ts:31,107-146,156-187` |
| **§2.4 Compatibilidad 100% hacia atrás de la API pública** (`message(locale, key, values?)`, `speechLanguage(locale)`, `isSpanishLocale(locale)`, `stringsForLocale(locale)`) | **Cumplido** | `packages/core/src/voice/messages.ts:15-61`<br>`packages/alexa-skill/src/i18n.ts:8-12` |
| **§3 Estructura de archivos objetivo** (`tsconfig.json`, `src/voice/{index,catalog,messages,voice-formatter}.ts`, `src/voice/locales/{en,es}.json`, `alexa-skill/src/i18n.ts`) | **Cumplido** | Verificado vía `git status --porcelain` y árbol de directorios. Además añade `packages/alexa-skill/test/i18n.test.ts` para probar `stringsForLocale` sin violar el DAG desde `core`. |
| **§4 Esquema JSON y paridad byte a byte** (32 claves en `messages`, 3 en `formatter`, 16 en `dialog`, incluyendo `switchEmptyReprompt` intacto en `en.json` y `es.json`) | **Cumplido** | `packages/core/src/voice/locales/en.json:1-59` (`switchEmptyReprompt` en l. 47)<br>`packages/core/src/voice/locales/es.json:1-59` (`switchEmptyReprompt` en l. 47)<br>`packages/core/src/voice/catalog.ts:66-78` |
| **§5.1 Contratos TypeScript** (`MessageKey`, `FormatterKey`, `DialogKey` vía `keyof typeof enJson.*`, `VoiceLocaleCatalog`, `PartialVoiceLocaleCatalog`) | **Cumplido** | `packages/core/src/voice/catalog.ts:10-28` |
| **§5.2 Algoritmo de normalización y resolución** (`DEFAULT_FALLBACK_LOCALE`, `normalizeLocaleTag`, `primaryLanguageSubtag`, secuencia de búsqueda en `resolveVoiceCatalog`) | **Cumplido** | `packages/core/src/voice/catalog.ts:31,107-146` |
| **§5.3 Registro y fusión de overrides parciales** (`registerVoiceLocale` normaliza tag, resuelve base `primaryLanguageSubtag` o `"en"`, hace merge de los 3 namespaces, valida con `VoiceLocaleCatalogSchema` y guarda en `catalogMap`) | **Cumplido** *(ver `m-02`)* | `packages/core/src/voice/catalog.ts:156-187` |
| **§6.1 Refactor de `packages/core/src/voice/messages.ts`** (`message`, `formatterText`, `dialogStrings`, `isSpanishLocale` deprecado basado en `primaryLanguageSubtag`, `speechLanguage`) | **Cumplido** *(ver `m-01`)* | `packages/core/src/voice/messages.ts:15-61` |
| **§6.2 Refactor de `packages/core/src/voice/voice-formatter.ts`** (elimina `isSpanishLocale` y ternarios hardcoded; usa `formatterText` para `promptInstruction`, `codeBlockOnly`, `linkLabel` y `message` para `emptyAgentResponse`) | **Cumplido** *(ver `m-01`)* | `packages/core/src/voice/voice-formatter.ts:1,24-27,39-41,54-55,70-71` |
| **§6.3 Refactor de `packages/alexa-skill/src/i18n.ts`** (`SpeechStrings = VoiceDialogCatalog`, `stringsForLocale` delega en `dialogStrings(locale)`) | **Cumplido** | `packages/alexa-skill/src/i18n.ts:1-12` |
| **§6.4 Build y empaquetado (`packages/core/tsconfig.json`)** (`include: ["src/**/*.ts", "src/**/*.json"]`, `import ... with { type: "json" }`, copia de JSON a `dist/voice/locales/*.json`) | **Cumplido** | `packages/core/tsconfig.json:8`<br>`packages/core/src/voice/catalog.ts:2-3`<br>`packages/core/dist/voice/locales/{en,es}.json` |
| **§7 Flujo de contribución comunitaria** (`BUILTIN_LOCALES` en `catalog.ts` + validación automática de esquema y paridad de placeholders sobre `src/voice/locales/*.json`) | **Cumplido** | `packages/core/src/voice/catalog.ts:189-196`<br>`packages/core/test/voice.test.ts:112-199` |
| **§8.1 Tests de paridad y validación de esquema de catálogos built-in** | **Cumplido** | `packages/core/test/voice.test.ts:144-199` |
| **§8.2 Tests de resolución jerárquica** (exacto, idioma base `es-AR`/`en-GB`/`es_MX`, fallback desconocido `ja-JP`/`""`) | **Cumplido** | `packages/core/test/voice.test.ts:201-238` |
| **§8.3 Tests de extensibilidad en runtime (`registerVoiceLocale`)** (nuevo idioma `"pt"` con resolución `"pt-BR"` en `message`, `VoiceFormatter` y `stringsForLocale`; override regional parcial sin afectar `"es-ES"` ni `"es"`) | **Cumplido** *(ver `m-03`)* | `packages/core/test/voice.test.ts:240-306`<br>`packages/alexa-skill/test/i18n.test.ts:68-77` |
| **§8.4 Paridad de regresión** (los 292 tests preexistentes pasan sin modificar su semántica) | **Cumplido** | **22 archivos de test, 334 tests en verde** (292 preexistentes + 33 nuevos en `core/test/voice.test.ts` + 9 nuevos en `alexa-skill/test/i18n.test.ts`). |

---

## 3. Detalle de hallazgos

### BLOQUEANTE

Ninguno. No se han encontrado fallos bloqueantes.

### MAYOR

Ninguno. No se han encontrado fallos mayores de corrección, seguridad ni arquitectura.

---

### MENOR

#### `m-01` — `message()` y `VoiceFormatter.formatForSpeech()` interpretan patrones `$` (`$&`, `$$`, `$'`, `` $` ``) en valores de reemplazo y `message()` sustituye placeholders en múltiples pasadas
- **Severidad:** MENOR (defecto de implementación en caso límite).
- **Ubicación:** `packages/core/src/voice/messages.ts:15-24` y `packages/core/src/voice/voice-formatter.ts:54-55`.
- **Evidencia:**
  En `packages/core/src/voice/messages.ts:19-23`:
  ```ts
  let text = resolveVoiceCatalog(locale).messages[key];
  for (const [name, value] of Object.entries(values)) {
    text = text.replaceAll(`{${name}}`, value);
  }
  return text;
  ```
  Y en `packages/core/src/voice/voice-formatter.ts:54-55`:
  ```ts
  const linkLabel = formatterText(locale, "linkLabel");
  text = text.replace(/https?:\/\/[^\s<>"'\])]+/g, linkLabel);
  ```
  1. En ECMAScript, tanto `String.prototype.replaceAll(searchString, replaceValue)` como `String.prototype.replace(regex, replaceValue)` evalúan patrones especiales con `$` (`$&`, `$$`, `$'`, `` $` ``) cuando el segundo argumento es un `string` en lugar de una función `() => value`. Verificado directamente contra `packages/core/dist/index.js`:
     - `message("en-US", "contextSwitched", { agent: "foo$&bar" })` devuelve `"Okay, I will use foo{agent}bar from now on."` (reinsertando el token `{agent}` en vez de `"foo$&bar"`).
  2. El bucle `for (const [name, value] of Object.entries(values))` realiza sustituciones secuenciales sobre la cadena ya modificada. Si el primer valor contiene el nombre de un placeholder posterior (p. ej. `{ agent: "{workspace}", workspace: "backend" }` en `contextSwitchedWorkspace`), la segunda iteración sustituye `{workspace}` dentro del valor de `agent`, produciendo `"Okay, I will use backend in backend from now on."` (el mismo patrón de doble sustitución que se corrigió en `GenericCliDriver.substitute()` durante la Ronda 2 de Fase 1).
- **Por qué importa:** En el código actual solo `contextSwitched` y `contextSwitchedWorkspace` usan placeholders y sus valores provienen de `displayName` en `config.json` (no del transcript de voz no confiable), por lo que el impacto actual es bajo. Sin embargo, Fase 2 añadirá más mensajes parametrizados (progreso de herramientas, retos PIN, errores de drivers), donde un valor dinámico podría contener `$` o llaves `{...}`.
- **Corrección sugerida:**
  Reemplazar el bucle en `packages/core/src/voice/messages.ts:19-23` por una única pasada con función de reemplazo:
  ```ts
  export function message(
    locale: string,
    key: MessageKey,
    values: Record<string, string> = {}
  ): string {
    const template = resolveVoiceCatalog(locale).messages[key];
    return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name: string) =>
      Object.hasOwn(values, name) ? (values[name] ?? match) : match
    );
  }
  ```
  Y en `packages/core/src/voice/voice-formatter.ts:55`, usar un callback para evitar patrones `$` en `linkLabel`:
  ```ts
  text = text.replace(/https?:\/\/[^\s<>"'\])]+/g, () => linkLabel);
  ```

#### `m-02` — `registerVoiceLocale()` acepta tags vacíos/malformados, falla con `ZodError` ante propiedades opcionales con valor `undefined` explícito y devuelve catálogos mutables sin `Object.freeze`
- **Severidad:** MENOR (endurecimiento de runtime / inmutabilidad).
- **Ubicación:** `packages/core/src/voice/catalog.ts:46-50,123-146,171-187`.
- **Evidencia:**
  Verificado ejecutando `node --input-type=module` contra `packages/core/dist/index.js`:
  1. **Aceptación de locale vacío o sin subtag primario:** `registerVoiceLocale("   ", { messages: { cancelDone: "Empty!" } })` normaliza `"   "` a `""` (`catalog.ts:175`) y ejecuta `catalogMap.set("", complete)` (`catalog.ts:185`). A partir de ese momento, `getRegisteredLocales()` devuelve `["en", "es", ""]` y `resolveVoiceCatalog("")` o `resolveVoiceCatalog("   ")` encuentra `""` por coincidencia exacta (`catalog.ts:126-129`) en lugar de caer al catálogo de referencia `DEFAULT_FALLBACK_LOCALE` (`"en"`). Lo mismo ocurre con tags como `"-mx"` donde `primaryLanguageSubtag("-mx")` es `""`.
  2. **Fallo cuando un objeto parcial incluye `{ key: undefined }`:** `partialShape` (`catalog.ts:46-50`) define `z.string().optional()`. Cuando se pasa un objeto con una clave cuya propiedad vale `undefined` en runtime (`registerVoiceLocale("fr", { messages: { cancelDone: undefined } })`), `PartialVoiceLocaleCatalogSchema.parse(catalog)` conserva la propiedad `{ cancelDone: undefined }`. Luego el spread `{ ...base.messages, ...(partial.messages ?? {}) }` (`catalog.ts:180`) pisa el string de `base.messages.cancelDone` con `undefined`, haciendo que `VoiceLocaleCatalogSchema.parse(merged)` (`catalog.ts:184`) lance `ZodError` (`expected: 'string', received: 'undefined'`).
  3. **Referencias compartidas mutables en `catalogMap`:** `registerVoiceLocale` almacena y devuelve el objeto `complete` sin congelarlo (`Object.freeze`). Dado que `resolveVoiceCatalog(locale)`, `dialogStrings(locale)` y `stringsForLocale(locale)` devuelven directamente la referencia guardada en `catalogMap`, cualquier mutación accidental por un consumidor (`resolveVoiceCatalog("es-ES").messages.cancelDone = "..."`) corrompe el catálogo global en memoria para todo el proceso.
- **Por qué importa:** Como API pública de extensibilidad en `@any-agent-alexa/core`, `registerVoiceLocale` y `resolveVoiceCatalog` deben ser defensivos frente a entradas dinámicas y garantizar que los catálogos registrados sean inmutables una vez validados.
- **Corrección sugerida:**
  1. Validar en `registerVoiceLocale` que `tag` sea un tag BCP-47 no vacío con subtag primario válido (p. ej. `/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/`).
  2. Filtrar entradas con valor `undefined` al fusionar cada namespace (o construir un helper `mergeDefined(base.messages, partial.messages)`).
  3. Congelar superficial y profundamente el catálogo validado (`Object.freeze({ messages: Object.freeze(complete.messages), formatter: Object.freeze(complete.formatter), dialog: Object.freeze(complete.dialog) })`) antes de guardarlo en `catalogMap`.

#### `m-03` — Mutación del registro global `catalogMap` en tests sin limpieza (`afterEach`) y dependencia del orden de ejecución en `packages/core/test/voice.test.ts`
- **Severidad:** MENOR (calidad y aislamiento de tests).
- **Ubicación:** `packages/core/test/voice.test.ts:154-161,240-306` y `packages/alexa-skill/test/i18n.test.ts:68-77`.
- **Evidencia:**
  1. En `packages/core/test/voice.test.ts:158-161`:
     ```ts
     it("registers exactly one locale per catalog file", () => {
       const files = LOCALE_FILES.map((file) => file.slice(0, -".json".length));
       expect([...getRegisteredLocales()].sort()).toEqual(files.sort());
     });
     ```
     Más abajo, en el mismo archivo, `describe("runtime voice locale registration")` ejecuta `registerVoiceLocale("pt", ...)` (`voice.test.ts:242`) y `registerVoiceLocale("es-CL", ...)` (`voice.test.ts:285`), mutando permanentemente el `catalogMap` global del módulo sin restaurarlo en `afterEach`. El test de la línea 158 solo pasa porque su bloque `describe` se declara antes; si se ejecuta Vitest con `--sequence.shuffle` o se añade un test posterior que verifique `getRegisteredLocales()`, `getRegisteredLocales()` contiene `["en", "es", "es-cl", "pt"]` y falla.
  2. Debido a esta falta de limpieza del registro entre tests, `voice.test.ts:285` tuvo que probar el override regional con `"es-CL"` en lugar de `"es-MX"` (que es el caso pedido literalmente en `docs/SPEC-voice-i18n.md` §8.3: *"Registering a partial regional override (e.g., `"es-MX"` overriding only `messages.cancelDone`) returns the override for `"es-MX"`, falls back to `"es"` for all other keys, and leaves `"es-ES"` untouched"*), ya que registrar `"es-MX"` sin limpieza habría dejado `"es-mx"` sobreescrito para los tests posteriores del mismo archivo (como `voice.test.ts:328`).
- **Por qué importa:** Según las buenas prácticas de la skill `vitest`, las mutaciones sobre registros singletons a nivel de módulo deben limpiarse en `afterEach` para evitar acoplamiento al orden de ejecución y permitir probar overrides reales sobre `"es-MX"`.
- **Corrección sugerida:** Exportar un helper `resetVoiceLocales()` (o `unregisterVoiceLocale(locale: string): boolean`) en `packages/core/src/voice/catalog.ts`, invocarlo en `afterEach` dentro de `packages/core/test/voice.test.ts` y `packages/alexa-skill/test/i18n.test.ts`, e incluir el caso explícito con `"es-MX"` además de `"es-CL"`.

---

### NIT

#### `N-01` — `VoiceLocaleCatalogSchema` permite cadenas vacías `""` porque `completeShape` usa `z.string()` sin `.min(1)`
- **Severidad:** NIT.
- **Ubicación:** `packages/core/src/voice/catalog.ts:40-50,90-102,162`.
- **Evidencia:** `completeShape` y `partialShape` validan cada clave con `z.string()` (sin `.min(1)`), en parte porque `EMPTY_CATALOG` (`catalog.ts:98-102`) rellena todas las claves con `""` para hacer bootstrap del registro de `"en"`. Como consecuencia, `registerVoiceLocale("it", { messages: { cancelDone: "" } })` o una clave traducida accidentalmente como `""` en un nuevo `<lang>.json` pasa `VoiceLocaleCatalogSchema` sin error.
- **Corrección sugerida:** Usar `enJson` directamente como base de bootstrap en `mergeBaseCatalog` (eliminando `blankCatalog` y `EMPTY_CATALOG`) y validar los valores con `z.string().min(1)` en `completeShape` y `partialShape`.

#### `N-02` — `packages/core/test/voice.test.ts` inspecciona `src/voice/locales/` pero ningún test verifica la copia en `dist/voice/locales/`
- **Severidad:** NIT.
- **Ubicación:** `packages/core/test/voice.test.ts:112`.
- **Evidencia:** `LOCALES_DIR` apunta a `new URL("../src/voice/locales/", import.meta.url)`. Aunque `tsc -b` copia correctamente `en.json` y `es.json` a `packages/core/dist/voice/locales/` gracias a `"include": ["src/**/*.ts", "src/**/*.json"]` en `packages/core/tsconfig.json:8`, si en el futuro se modificara `tsconfig.json` quitando `"src/**/*.json"`, `vitest run` (que ejecuta contra `src/`) seguiría pasando mientras el paquete compilado en `dist/` fallaría al importarse en Node.js.
- **Corrección sugerida:** Mantener la lectura de `src/voice/locales/` y añadir una aserción ligera sobre `packages/core/tsconfig.json` (`include` contiene `"src/**/*.json"`).

#### `N-03` — Desfase menor de documentación en `docs/SPEC-voice-i18n.md` y recuento de tests en `README.md`
- **Severidad:** NIT (documentación).
- **Ubicación:** `docs/SPEC-voice-i18n.md:3,279` y `README.md:178,250`.
- **Evidencia:**
  1. `docs/SPEC-voice-i18n.md:3` mantiene `**Status:** Draft (Pending User Approval before Implementation)`.
  2. `docs/SPEC-voice-i18n.md:279,289` menciona añadir todos los tests de §8 en `packages/core/test/voice.test.ts`, incluyendo la verificación de `stringsForLocale("pt-BR")`. El implementador colocó acertadamente los tests de `stringsForLocale` en `packages/alexa-skill/test/i18n.test.ts` (evitando que `packages/core` importe `@any-agent-alexa/alexa-skill` y rompa el DAG de dependencias). Conviene reflejar `packages/alexa-skill/test/i18n.test.ts` en §3 y §8 de `docs/SPEC-voice-i18n.md`.
  3. `README.md:178,250` sigue indicando `21 test files, 292 tests` (tras este cambio son `22 test files, 334 tests`).

---

## 4. Evidencia de verificación ejecutada

Todos los comandos se ejecutaron directamente desde la raíz del repositorio `/Users/mikel/dev/any-agent-to-alexa` (macOS darwin, Node.js `v24.13.0`):

### 4.1 Estado del árbol Git (`git status --porcelain` y `git diff --stat`)

```text
$ git status --porcelain
 M packages/alexa-skill/src/i18n.ts
 M packages/core/src/voice/index.ts
 M packages/core/src/voice/messages.ts
 M packages/core/src/voice/voice-formatter.ts
 M packages/core/test/voice.test.ts
 M packages/core/tsconfig.json
?? packages/alexa-skill/test/i18n.test.ts
?? packages/core/src/voice/catalog.ts
?? packages/core/src/voice/locales/

$ git diff --stat
 packages/alexa-skill/src/i18n.ts           |  73 +-------
 packages/core/src/voice/index.ts           |  20 ++-
 packages/core/src/voice/messages.ts        | 175 +++++--------------
 packages/core/src/voice/voice-formatter.ts |  13 +-
 packages/core/test/voice.test.ts           | 267 ++++++++++++++++++++++++++++-
 packages/core/tsconfig.json                |   2 +-
 6 files changed, 343 insertions(+), 207 deletions(-)
```

No existen archivos temporales, artefactos de build ni ficheros espurios sin rastrear en el árbol de trabajo.

### 4.2 Build limpio, Typecheck, Suite de Tests y artefactos JSON en `dist/`

```text
$ pnpm clean && pnpm build && pnpm typecheck && pnpm test
$ pnpm -r exec rm -rf dist *.tsbuildinfo
$ tsc -b
$ pnpm -r exec tsc --noEmit
$ vitest run

 ✓ packages/drivers/test/opencode.test.ts (12 tests)
 ✓ packages/drivers/test/generic-cli.test.ts (11 tests)
 ✓ packages/drivers/test/claude-code.test.ts (11 tests)
 ✓ packages/cli/test/cli.test.ts (18 tests)
 ✓ packages/alexa-skill/test/handlers.test.ts (66 tests)
 ✓ packages/core/test/storage.test.ts (13 tests)
 ✓ packages/bridge-server/test/bridge-server.test.ts (13 tests)
 ✓ packages/alexa-skill/test/verifier.test.ts (11 tests)
 ✓ packages/alexa-skill/test/skill-package.test.ts (25 tests)
 ✓ packages/core/test/router.test.ts (13 tests)
 ✓ packages/core/test/voice.test.ts (41 tests)
 ✓ packages/core/test/config.test.ts (15 tests)
 ✓ packages/cli/test/index.test.ts (3 tests)
 ✓ packages/core/test/policy.test.ts (4 tests)
 ✓ packages/bridge-server/test/gateway.test.ts (3 tests)
 ✓ packages/core/test/agent-hint.test.ts (9 tests)
 ✓ packages/drivers/test/registry.test.ts (5 tests)
 ✓ packages/drivers/test/opencode-version.test.ts (10 tests)
 ✓ packages/alexa-skill/test/i18n.test.ts (9 tests)
 ✓ packages/drivers/test/acp.test.ts (9 tests)
 ✓ packages/drivers/test/opencode-acp.test.ts (13 tests)
 ✓ packages/core/test/job-manager.test.ts (20 tests)

 Test Files  22 passed (22)
      Tests  334 passed (334)
   Duration  7.67s
```

- **Línea base previa:** 21 archivos de test, 292 tests.
- **Resultado actual:** **22 archivos de test, 334 tests (+42 tests nuevos, 0 fallos).**

Inspección de `packages/core/dist/voice/locales`:

```text
$ ls -l packages/core/dist/voice/locales
total 32
-rw-r--r--@ 1 mikel  staff  4910 Nov 29 17:09 en.json
-rw-r--r--@ 1 mikel  staff  5234 Nov 29 17:09 es.json
```

### 4.3 Verificación directa en runtime contra `packages/core/dist/index.js` (casos límite fuera de la suite)

Se ejecutaron sondas efímeras con `node --input-type=module -e ...` directamente contra el build ESM compilado `packages/core/dist/index.js` (sin dejar artefactos en el repositorio):

1. **Paridad byte a byte de las 32 claves de `messages`, 3 de `formatter` y 16 de `dialog` en `en.json` y `es.json` frente a `HEAD`:**
   - Resultado: `EN messages exact match: true`, `ES messages exact match: true`, `switchEmptyReprompt` idéntico byte a byte tanto en inglés como en español.
2. **Seguridad frente a Prototype Pollution en `registerVoiceLocale`:**
   - `JSON.parse('{"messages":{"__proto__":{"polluted":"yes"}}}')` → rechazado por Zod (`unrecognized_keys`), `({}).polluted === undefined`.
   - `JSON.parse('{"messages":{"constructor":"x"}}')` → rechazado por Zod (`unrecognized_keys: ['constructor']`).
3. **Sonda de casos límite no cubiertos por los nuevos tests (que originaron `m-01`, `m-02` y `N-01`):**
   - `message("en-US", "contextSwitched", { agent: "foo$&bar" })` → `"Okay, I will use foo{agent}bar from now on."` (`m-01`).
   - `message("en-US", "contextSwitchedWorkspace", { agent: "{workspace}", workspace: "backend" })` → `"Okay, I will use backend in backend from now on."` (`m-01`).
   - `registerVoiceLocale("fr", { messages: { cancelDone: undefined } })` → lanza `ZodError` (`expected: 'string', received: 'undefined'`, `path: ['messages', 'cancelDone']`) (`m-02`).
   - `registerVoiceLocale("   ", { messages: { cancelDone: "Empty locale!" } })` → registra `""` en `catalogMap` y altera `resolveVoiceCatalog("")` (`m-02`).
   - `resolveVoiceCatalog("es-ES").messages.cancelDone = "MUTATED"` → muta el objeto almacenado en `catalogMap` (`m-02`).

---

## 5. Riesgos residuales y recomendaciones de seguimiento

1. **Endurecimiento previo a Fase 2 (`m-01`, `m-02`, `N-01`):**
   - Antes de añadir las nuevas claves de Fase 2 (retos de PIN verbal, narración de progreso de herramientas, errores de `codex`/`hermes`), conviene cambiar `message()` a sustitución regex en una sola pasada con callback, validar que `locale` en `registerVoiceLocale` no sea vacío, ignorar propiedades `undefined` en el merge parcial, aplicar `Object.freeze` a los catálogos registrados y exigir `z.string().min(1)` en `VoiceLocaleCatalogSchema`.
2. **Aislamiento del registro global en tests (`m-03`):**
   - Añadir un helper de restauración del registro (o `unregisterVoiceLocale`) en `afterEach` de `voice.test.ts` e `i18n.test.ts` para que los tests sean inmunes a `--sequence.shuffle`.
3. **Diferencia entre idioma de texto (`resolveVoiceCatalog`) y voz TTS de Alexa (`speechLanguage`):**
   - Tal como documenta `messages.ts:49-53`, `speechLanguage(locale)` sigue devolviendo `SupportedLocale` (`"es-ES" | "es-MX" | "en-US"`). Si en el futuro se añade un catálogo comunitario como `pt.json` o `fr.json`, los textos hablados se resolverán en portugués/francés pero `SupportedLocale` en `contracts/index.ts` deberá ampliarse cuando se añadan los respectivos interaction models en `packages/alexa-skill/skill-package/`.

---

## 6. Skills aplicadas y dónde influyeron

Se leyeron los `SKILL.md` requeridos en `.agents/skills/` antes de auditar el diff:

| Skill (`.agents/skills/<skill>/SKILL.md`) | Qué se auditó con la skill | Hallazgos donde influyó |
|---|---|---|
| **`typescript-advanced-types`** | • Derivación de uniones literales `MessageKey`, `FormatterKey`, `DialogKey` vía `keyof typeof enJson.*` (`packages/core/src/voice/catalog.ts:10-12`).<br>• Tipos mapeados `CompleteShape<K>` y `PartialShape<K>` para construir esquemas Zod tipados (`catalog.ts:37-50`).<br>• Interacción entre `PartialVoiceLocaleCatalog`, `exactOptionalPropertyTypes: true`, `noUncheckedIndexedAccess: true` y `z.string().optional()` al hacer spread `{ ...base.messages, ...(partial.messages ?? {}) }`.<br>• Import attributes ESM (`with { type: "json" }`) y emisión limpia de `catalog.d.ts` bajo `module: "NodeNext"`. | Influyó directamente en **`m-02`** (comportamiento en runtime cuando una propiedad opcional de `PartialVoiceLocaleCatalog` tiene valor `undefined` explícito y pisa la clave del catálogo base durante el spread). |
| **`vitest`** | • Calidad de tests parametrizados con `it.each` para validación de esquema, paridad de claves/placeholders y resolución jerárquica (`packages/core/test/voice.test.ts:163-229`, `packages/alexa-skill/test/i18n.test.ts:64-66`).<br>• Aislamiento del estado global mutable (`catalogMap`) entre bloques `describe` y entre archivos de test (`voice.test.ts` e `i18n.test.ts`).<br>• Cobertura de casos límite en sustitución de placeholders. | Influyó directamente en **`m-03`** (detección de mutación de `catalogMap` sin limpieza en `afterEach`, dependencia del orden entre bloques `describe` en `voice.test.ts:158` y uso de `"es-CL"` en vez de `"es-MX"`) y en **`m-01`** (casos límite de reemplazo no cubiertos por tests). |
| **`monorepo-management`** | • Preservación estricta del DAG de paquetes (`cli → bridge-server → {alexa-skill, drivers} → core`) y verificación de que `core` solo depende de `zod` y `node:*`.<br>• Separación correcta de `packages/alexa-skill/test/i18n.test.ts` respecto a `packages/core/test/voice.test.ts` para no importar `alexa-skill` desde `core`.<br>• Configuración `"include": ["src/**/*.ts", "src/**/*.json"]` en `packages/core/tsconfig.json`, compilación incremental `tsc -b`, copia de `locales/*.json` a `packages/core/dist/voice/locales/` y distribución mediante `"files": ["dist"]` en `packages/core/package.json`. | Confirmó la conformidad del DAG y del empaquetado de assets JSON en `dist/`, e influyó en **`N-02`** y **`N-03`** (ubicación arquitectónicamente correcta de `packages/alexa-skill/test/i18n.test.ts` frente al texto de `docs/SPEC-voice-i18n.md` §8). |
