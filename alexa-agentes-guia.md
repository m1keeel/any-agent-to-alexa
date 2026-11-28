# Conectar agentes (OpenCode, Hermes) con Alexa

Guía para construir tu propia herramienta que permita hablarle a un agente de IA a través de Alexa: repos útiles, arquitectura propuesta, esqueleto de código y riesgos a tener en cuenta.

> **Nota sobre la fuente de la información.** La sección de repos viene de una búsqueda en GitHub/PyPI/blogs (noviembre 2026). La arquitectura, los límites de Alexa y el código de ejemplo son recomendaciones técnicas mías: **verifica los detalles de API contra la documentación oficial** antes de construir (OpenCode, Hermes y Alexa Skills Kit cambian rápido).

---

## 1. Resumen

- **No existe (que yo haya encontrado) un proyecto "listo" para OpenCode + Alexa.**
- Para **Hermes** hay un puente en desarrollo (Hermes Home), una integración vía Home Assistant y guías de arquitectura.
- El patrón común a todos es el mismo:

```
Voz → Alexa Skill → HTTPS → Bridge propio → API del agente → respuesta → voz
```

- El mayor problema de diseño no es la conexión, sino la **latencia**: Alexa espera pocos segundos y un agente de código puede tardar minutos. Por eso la arquitectura debe ser **asíncrona**.

---

## 2. Repos útiles

### 2.1 Hermes + Alexa

| Repo | Qué hace | Estado / notas |
|---|---|---|
| [`manuvamp/hermes-home`](https://glama.ai/mcp/servers/manuvamp/hermes-home/tree) | Puente entre **Alexa+** (que habla con servidores MCP remotos Streamable-HTTP) y Hermes (que solo trae un servidor MCP stdio). Expone pocas herramientas (calendario, issues de GitHub, `send_message`) y mantiene las tareas largas asíncronas vía `/v1/runs`. | Su roadmap marca como pendientes: onboarding con túnel + OAuth 2.1 y validación en dispositivo Alexa físico. **Requiere Alexa+.** Excelente referencia de diseño. |
| [`rusty4444/hermes-voice-ha-integration`](https://github.com/rusty4444/hermes-voice-ha-integration) | Integración personalizada de Home Assistant que usa Hermes como cerebro de voz/chat (agente de conversación de HA Assist ↔ Hermes por WebSocket). Instalable por HACS o manual. | Ruta indirecta: HA como intermediario y luego exponer HA a Alexa. Versión 0.0.x. |
| [`majorminorlabs/hermes-voice`](https://github.com/majorminorlabs/hermes-voice) | Proyecto de voz con Hermes; su documentación de troubleshooting menciona subir un modelo "Hey Hermes" a un Echo (reemplaza la palabra "Alexa"). | Enfoque distinto: cambia la wake word en lugar de usar una skill. Revisa el README antes de asumir nada. |
| [`intentframe/agent-integrations`](https://github.com/intentframe/agent-integrations) | Plugin de Hermes con instalador. | No es de Alexa; aparece en búsquedas de Hermes. Solo como ejemplo de empaquetado de plugins. |

### 2.2 OpenCode (base para tu puente)

| Repo | Qué aporta |
|---|---|
| [`leiverkus/opencode-talk-bridge`](https://pypi.org/project/opencode-talk-bridge/) | Maneja una instancia local de OpenCode desde Nextcloud Talk: long-polling del chat → HTTP a `opencode serve` ← SSE. **Es el mismo patrón que necesitas**, cambiando Nextcloud por Alexa. |
| [`opencolin/codeview`](https://github.com/opencolin/codeview) | Bridge en Node que se suscribe al stream SSE de OpenCode (`@opencode-ai/sdk`, `client.event.subscribe()`) y lo retransmite por WebSocket. Referencia para consumir eventos (`session.idle`, `session.error`, `message.part.updated`, etc.). |
| [`Olbrasoft/opencode-voice-plugin`](https://github.com/Olbrasoft/opencode-voice-plugin) | Plugin de OpenCode con herramienta `speak` (TTS). Solo salida de voz, útil para ver cómo se escribe un plugin. |
| [`superultrainc/opencode-superwhisper`](https://github.com/superultrainc/opencode-superwhisper) | Bucle de voz con Superwhisper: notifica al terminar y devuelve tu respuesta hablada como siguiente prompt. Buena referencia del flujo "agente termina → avisa → tú respondes". |
| crate [`opencode-voice`](https://docs.rs/opencode-voice/0.1.4/opencode_voice/bridge/) | Cliente HTTP + cliente SSE para la API de OpenCode, en Rust. |

### 2.3 Piezas genéricas Alexa + LLM

| Repo | Qué aporta |
|---|---|
| [`paulotruta/alexa-skill-llm-intent`](https://github.com/paulotruta/alexa-skill-llm-intent) | Plantilla de skill (Python) que reenvía lo que dices a un LLM y lee la respuesta. Se puede adaptar para apuntar a tu bridge en vez de a OpenAI. Licencia MIT. |
| [`buddyh/alexa-cli`](https://github.com/buddyh/alexa-cli) | CLI para controlar Echos: hablar, anunciar, comandos de voz, rutinas. Útil para la **dirección inversa** (que tu agente le hable a Alexa). |
| [`ewenchou/alexa-agent`](https://github.com/ewenchou/alexa-agent) | Cliente Python para Alexa Voice Service por texto. Más antiguo; solo como referencia. |
| [`bitscooplabs/opsbuddy`](https://github.com/bitscooplabs/opsbuddy) | Skill de Alexa para consultar estado de infraestructura, con account linking vía Google. Referencia de skill + backend con cuenta enlazada. |
| Pipedream (Amazon Alexa + GitHub) | Expone herramientas de Alexa por MCP dentro de agentes. Es una plataforma comercial, sirve para prototipar. |

---

## 3. Opciones de enfoque

| Opción | Cómo funciona | Pros | Contras |
|---|---|---|---|
| **A. Skill custom + bridge propio** (recomendada) | Skill de Alexa → bridge HTTPS → API del agente | Control total, sirve para cualquier agente | Debes hacer tú el bridge y manejar la asincronía |
| **B. Alexa+ con MCP remoto** (estilo Hermes Home) | Alexa+ llama a tu servidor MCP Streamable-HTTP | Menos código de skill, modelo más natural | Requiere Alexa+; el onboarding aún es inmaduro |
| **C. Vía Home Assistant** | Alexa ↔ HA ↔ agente | Reutilizas integraciones existentes | Una capa más; latencia y configuración |
| **D. Cambiar la wake word** (Hermes-voice) | El Echo despierta con otra palabra | Sin skill de Alexa | Pierdes "Alexa"; experimental |

La arquitectura de abajo desarrolla la **opción A**, diseñada para que la parte del agente sea intercambiable.

---

## 4. Arquitectura propuesta

### 4.1 Diagrama

```
┌────────┐   voz   ┌──────────────┐  HTTPS   ┌───────────────────────┐
│  Tú    │────────▶│ Echo / Alexa │─────────▶│  Alexa Skill (Lambda  │
└────────┘         └──────────────┘          │  o endpoint HTTPS)    │
     ▲                                       └──────────┬────────────┘
     │ voz (respuesta corta)                             │ HTTPS + secreto
     │                                                   ▼
     │                                       ┌───────────────────────┐
     │                                       │   BRIDGE (tu servicio)│
     │                                       │  - auth / allowlist   │
     │                                       │  - cola de trabajos   │
     │                                       │  - estado de tareas   │
     │                                       │  - adaptadores        │
     │                                       └───┬───────────────┬───┘
     │                                           │               │
     │                              ┌────────────▼───┐   ┌───────▼────────┐
     │                              │ Adapter OpenCode│  │ Adapter Hermes │
     │                              │ opencode serve  │  │ API /v1/runs   │
     │                              │ (HTTP + SSE)    │  │ o webhook      │
     │                              └─────────────────┘  └────────────────┘
     │                                           │
     └────── notificación (Telegram / push) ◀───┘  al terminar la tarea
```

El bridge corre en tu máquina o servidor. Se expone a Internet mediante un túnel (Tailscale Funnel, Cloudflare Tunnel) para que la skill pueda alcanzarlo; **el agente nunca se expone directamente**.

### 4.2 Componentes

1. **Alexa Skill (custom)**
   - Un intent de consulta con un slot de texto libre (`AMAZON.SearchQuery`). Este tipo de slot necesita una frase "portadora" en las muestras de habla (por ejemplo "pregunta a mi agente {consulta}"); no se puede hacer un intent que capture *todo* sin ninguna frase.
   - Intents adicionales: `EstadoIntent` ("cómo va"), `ResultadoIntent` ("léeme el resultado"), `CancelarIntent`, y los estándar (`AMAZON.HelpIntent`, `AMAZON.StopIntent`).
   - En modo de desarrollo la skill funciona en los dispositivos asociados a tu cuenta de Amazon sin publicarla, lo cual es suficiente para uso personal.

2. **Bridge**
   - API mínima: `POST /ask`, `GET /status/:jobId`, `GET /result/:jobId`, `POST /cancel/:jobId`.
   - Valida que la petición viene de tu skill (ver sección 6).
   - Guarda los trabajos (SQLite o Redis es suficiente).
   - Decide si la petición es **rápida** (responder en la misma llamada) o **larga** (encolar).

3. **Adaptadores de agente** (una interfaz común)
   ```ts
   interface AgentAdapter {
     start(prompt: string, ctx: { sessionId?: string }): Promise<{ jobId: string }>;
     status(jobId: string): Promise<"running" | "done" | "error" | "needs_approval">;
     result(jobId: string): Promise<string>;
     cancel(jobId: string): Promise<void>;
   }
   ```
   - **OpenCode:** lanzar `opencode serve`, crear sesión, enviar el prompt y escuchar eventos SSE (`session.idle` = terminó, `session.error` = falló). Revisa la spec OpenAPI que expone el propio servidor y la documentación en opencode.ai para los endpoints exactos.
   - **Hermes:** usar su API de ejecución (el proyecto Hermes Home usa `/v1/runs`) o un webhook.

4. **Canal de notificación de salida** (Telegram, ntfy, push). Cuando una tarea larga termina, el bridge te avisa ahí; es más fiable que intentar que Alexa te "llame".

### 4.3 Flujos

**Pregunta corta** (< ~5 s): Alexa → skill → bridge → agente → texto → Alexa lo lee.

**Tarea larga** (lo normal con agentes de código):
1. "Alexa, pregunta a mi agente que revise los tests fallidos."
2. La skill llama a `POST /ask`; el bridge crea el job y responde de inmediato con un `jobId`.
3. Alexa dice: *"Entendido, me pongo con ello."* (la respuesta vuelve en menos de unos segundos).
4. El bridge escucha el SSE del agente; al terminar, guarda el resultado y te envía una notificación con un resumen.
5. Más tarde: "Alexa, pregunta a mi agente cómo va" → `GET /status` / `GET /result` → Alexa lee un **resumen corto** (no logs ni diffs).

### 4.4 Cosas que la voz hace mal (diseña en consecuencia)

- Respuestas largas: pide al agente un resumen de 1–3 frases para voz y guarda el detalle para el canal de texto.
- Código y diffs: nunca los leas en voz alta; envíalos por Telegram o consúltalos en pantalla.
- Ambigüedad del reconocimiento de voz: confirma antes de ejecutar acciones con efectos.

---

## 5. Límites de Alexa a tener presentes

Verifica las cifras exactas en la documentación de Alexa Skills Kit, pero el diseño debe asumir:

- **Tiempo de respuesta corto** (del orden de ~8 segundos para que la skill responda). Por eso el modelo asíncrono es obligatorio.
- **Sesión de conversación limitada:** si no respondes tras una pregunta, Alexa cierra la sesión. Para continuar un hilo guarda tú el `sessionId` del agente.
- **Progressive response** permite decir algo mientras se procesa, pero no extiende el límite total.
- **Notificaciones proactivas** de Alexa solo existen para esquemas predefinidos, así que no cuentes con que Alexa te avise espontáneamente con texto libre: usa un canal externo.
- **Alexa+** y las skills "clásicas" son caminos distintos; asegúrate de cuál tiene tu cuenta/región antes de elegir la opción B.

---

## 6. Seguridad (lo más importante)

Conectar la voz a un agente que puede ejecutar comandos en tu máquina es una superficie de riesgo real.

1. **Verifica las peticiones de Alexa.** Valida la firma y el certificado de cada request (el SDK `ask-sdk` ofrece verificadores) y el `applicationId` de tu skill.
2. **Secreto compartido** entre skill y bridge (cabecera con token, o OAuth si usas account linking). No dejes el bridge sin autenticación detrás del túnel.
3. **Allowlist de usuarios:** acepta solo tu `userId` de Alexa.
4. **Modo lectura por defecto.** El agente accesible por voz debería poder leer, resumir y preguntar; las acciones de escritura o ejecución, solo bajo una política explícita.
5. **Sin aprobaciones por voz para acciones peligrosas** (borrar, `git push`, `rm`, despliegues). Si el agente pide permiso, que la aprobación se haga por otro canal (Telegram con botón, terminal).
6. **Aislamiento:** ejecuta el agente en un directorio/contenedor acotado; usa un usuario sin privilegios.
7. **Prompt injection:** el agente puede leer contenido externo (issues, web). No le des por voz permisos que no le darías leyendo un issue no confiable.
8. **Voice profile / PIN** para comandos sensibles si compartes el Echo con otras personas (o con visitas).
9. **Logs** de cada petición (qué se dijo, qué se ejecutó) para poder auditar.

---

## 7. Esqueleto de código

> Son esqueletos para orientarte, no código probado. Ajusta nombres de endpoints y SDK a las versiones actuales.

### 7.1 Skill de Alexa (Node.js / `ask-sdk-core`)

```ts
import * as Alexa from "ask-sdk-core";

const BRIDGE_URL = process.env.BRIDGE_URL!;
const BRIDGE_TOKEN = process.env.BRIDGE_TOKEN!;

async function bridge(path: string, init?: RequestInit) {
  const res = await fetch(`${BRIDGE_URL}${path}`, {
    ...init,
    headers: { "Authorization": `Bearer ${BRIDGE_TOKEN}`, "Content-Type": "application/json" },
  });
  if (!res.ok) throw new Error(`bridge ${res.status}`);
  return res.json();
}

const AskAgentHandler: Alexa.RequestHandler = {
  canHandle: (h) =>
    Alexa.getRequestType(h.requestEnvelope) === "IntentRequest" &&
    Alexa.getIntentName(h.requestEnvelope) === "AskAgentIntent",
  async handle(h) {
    const query = Alexa.getSlotValue(h.requestEnvelope, "query");
    const userId = h.requestEnvelope.session?.user.userId;
    const { jobId, quickAnswer } = await bridge("/ask", {
      method: "POST",
      body: JSON.stringify({ prompt: query, userId }),
    });
    const speech = quickAnswer ?? "Entendido, me pongo con ello. Te aviso cuando termine.";
    return h.responseBuilder.speak(speech).getResponse();
  },
};

const StatusHandler: Alexa.RequestHandler = {
  canHandle: (h) =>
    Alexa.getRequestType(h.requestEnvelope) === "IntentRequest" &&
    Alexa.getIntentName(h.requestEnvelope) === "StatusIntent",
  async handle(h) {
    const { summary } = await bridge("/status/last");
    return h.responseBuilder.speak(summary).getResponse();
  },
};

export const handler = Alexa.SkillBuilders.custom()
  .addRequestHandlers(AskAgentHandler, StatusHandler /* + Help, Stop, Cancel */)
  .lambda();
```

Modelo de interacción (fragmento, en español):

```json
{
  "interactionModel": {
    "languageModel": {
      "invocationName": "mi agente",
      "intents": [
        {
          "name": "AskAgentIntent",
          "slots": [{ "name": "query", "type": "AMAZON.SearchQuery" }],
          "samples": [
            "pregunta {query}",
            "dile que {query}",
            "pídele que {query}"
          ]
        },
        {
          "name": "StatusIntent",
          "samples": ["cómo va", "cuál es el estado", "ya terminó"]
        }
      ]
    }
  }
}
```

### 7.2 Bridge con adaptador de OpenCode (TypeScript, orientativo)

```ts
import Fastify from "fastify";
import { createOpencodeClient } from "@opencode-ai/sdk";

const app = Fastify();
const opencode = createOpencodeClient({ baseUrl: "http://127.0.0.1:4096" });

type Job = { id: string; status: "running" | "done" | "error"; summary?: string };
const jobs = new Map<string, Job>();

app.addHook("onRequest", async (req, reply) => {
  if (req.headers.authorization !== `Bearer ${process.env.BRIDGE_TOKEN}`) {
    reply.code(401).send({ error: "unauthorized" });
  }
});

app.post("/ask", async (req) => {
  const { prompt } = req.body as { prompt: string };

  // 1) crear sesión y lanzar el prompt SIN esperar (consulta la API actual:
  //    puede ser un endpoint "prompt_async" o similar)
  const session = await opencode.session.create({ body: { title: "voz" } });
  const jobId = session.data!.id;
  jobs.set(jobId, { id: jobId, status: "running" });

  void opencode.session.prompt({
    path: { id: jobId },
    body: { parts: [{ type: "text", text: `${prompt}\n\nResponde con un resumen de máximo 3 frases.` }] },
  });

  return { jobId };
});

// 2) escuchar eventos globales para marcar el fin de la tarea
(async () => {
  const events = await opencode.event.subscribe();
  for await (const ev of events.stream) {
    if (ev.type === "session.idle") {
      const id = ev.properties.sessionID;
      const job = jobs.get(id);
      if (job) { job.status = "done"; /* leer último mensaje y notificar por Telegram */ }
    }
    if (ev.type === "session.error") { /* marcar error y notificar */ }
  }
})();

app.get("/status/last", async () => {
  const last = [...jobs.values()].at(-1);
  if (!last) return { summary: "No tengo tareas recientes." };
  if (last.status === "running") return { summary: "Sigo trabajando en ello." };
  return { summary: last.summary ?? "Terminé, te mandé el detalle al móvil." };
});

app.listen({ port: 8787, host: "127.0.0.1" });
```

### 7.3 Adaptador de Hermes

Dos variantes razonables:
- **API de ejecución** (`/v1/runs` en Hermes Home): inicia el run, consulta estado por polling o stream, recupera el resultado. Estudia el código de `manuvamp/hermes-home` para ver el contrato exacto.
- **Webhook** hacia tu Hermes (el patrón del artículo de "voice bridge": la skill envía el texto a un endpoint y espera una respuesta). Úsalo solo para respuestas rápidas.

---

## 8. Despliegue

- **Skill:** Alexa Developer Console + AWS Lambda (región acorde a tu skill), o un endpoint HTTPS propio con certificado válido.
- **Bridge:** un VPS pequeño, una Raspberry Pi o tu propia máquina, junto con `opencode serve` en localhost.
- **Exposición:** Tailscale Funnel o Cloudflare Tunnel hacia el bridge; nunca abras el puerto del agente.
- **Persistencia:** SQLite (suficiente para uso personal).
- **Notificaciones:** bot de Telegram o ntfy.

---

## 9. Plan por fases

1. **Fase 0 – Eco:** skill que repite lo que dices al bridge y responde "recibido". Valida cuenta, túnel y firma.
2. **Fase 1 – Respuesta corta:** conecta el bridge a Hermes u OpenCode para preguntas de solo lectura y respuestas breves.
3. **Fase 2 – Asíncrono:** jobs, estado ("cómo va"), notificación por Telegram al terminar.
4. **Fase 3 – Seguridad:** allowlist, secreto, modo lectura, aprobaciones fuera de voz, logs.
5. **Fase 4 – Calidad de vida:** continuar sesiones, varios agentes seleccionables ("pregunta a Hermes…" / "pregunta a OpenCode…"), TTS personalizado.
6. **Fase 5 (opcional):** evaluar Alexa+ con MCP remoto si tu cuenta lo permite (opción B), usando Hermes Home como referencia.

---

## 10. Checklist antes de usarlo "de verdad"

- [ ] La skill verifica firma/certificado y `applicationId`.
- [ ] El bridge exige token y solo acepta tu `userId`.
- [ ] El agente accesible por voz está en modo lectura/sandbox.
- [ ] Ninguna acción destructiva se aprueba por voz.
- [ ] Las respuestas largas se resumen para voz y el detalle va por texto.
- [ ] Hay logs y un comando de cancelar.
- [ ] El túnel está restringido y el puerto del agente no es público.

---

## 11. Enlaces de referencia

- Hermes Home (Alexa+ ↔ Hermes): https://glama.ai/mcp/servers/manuvamp/hermes-home/tree
- Hermes × Home Assistant: https://github.com/rusty4444/hermes-voice-ha-integration
- Hermes Voice: https://github.com/majorminorlabs/hermes-voice
- opencode-talk-bridge: https://pypi.org/project/opencode-talk-bridge/
- codeview (SSE de OpenCode): https://github.com/opencolin/codeview
- opencode-voice-plugin: https://github.com/Olbrasoft/opencode-voice-plugin
- opencode-superwhisper: https://github.com/superultrainc/opencode-superwhisper
- alexa-skill-llm-intent: https://github.com/paulotruta/alexa-skill-llm-intent
- alexa-cli: https://github.com/buddyh/alexa-cli
- Documentación de OpenCode: https://opencode.ai/docs
- Alexa Skills Kit: https://developer.amazon.com/alexa/alexa-skills-kit
