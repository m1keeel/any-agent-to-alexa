import type { SupportedLocale } from "../contracts/index.js";

export type MessageKey =
  | "noJob"
  | "jobNotFound"
  | "working"
  | "waitMoment"
  | "resultPending"
  | "completedFallback"
  | "failed"
  | "cancelled"
  | "nothingToCancel"
  | "cancelDone"
  | "alreadyRunning"
  | "pendingAck"
  | "agentNotFound"
  | "workspaceNotFound"
  | "ambiguous"
  | "agentNotSpecified"
  | "policyConfirmWrite"
  | "driverNotFound"
  | "driverStartFailed"
  | "jobTimeout"
  | "approvalUnsupported"
  | "opencodeVersionUnsupported"
  | "opencodeVersionMismatch"
  | "opencodeTransportMismatch"
  | "opencodeBinaryNotFound"
  | "opencodeHttpAuthFailed"
  | "opencodeProviderLimit"
  | "opencodeFreeModelRefused"
  | "genericError"
  | "contextSwitched"
  | "contextSwitchedWorkspace"
  | "emptyAgentResponse";

export function isSpanishLocale(locale: string): boolean {
  return locale.toLowerCase().startsWith("es");
}

const EN: Record<MessageKey, string> = {
  noJob: "You have not asked an agent anything yet.",
  jobNotFound: "I could not find that task.",
  working: "The agent is still working on it. Ask me how it is going in a moment.",
  waitMoment: "The agent is still working. Give me a moment and ask again.",
  resultPending:
    "The task has not finished yet. Ask me for the status or the result again shortly.",
  completedFallback: "The agent finished without a spoken answer. Check the task history.",
  failed: "The task failed.",
  cancelled: "The task has been cancelled.",
  nothingToCancel: "There is no active task to cancel.",
  cancelDone: "Okay, I cancelled the task.",
  alreadyRunning: "There is already an active task with this agent. Ask me how it is going.",
  pendingAck: "The agent is working on it. Ask me how it is going in a moment.",
  agentNotFound: "I could not find that agent. Check the aliases in your configuration.",
  workspaceNotFound: "I could not find that project. Check the workspace names in your configuration.",
  ambiguous: "I found more than one match. Please be more specific.",
  agentNotSpecified: "Tell me which agent to use, for example: tell Claude to check the tests.",
  policyConfirmWrite:
    "This agent is configured for confirm-write, which needs verbal PIN confirmation and is not available in Phase 1.",
  driverNotFound: "The configured driver is not registered. Run the doctor command.",
  driverStartFailed: "I could not start the agent.",
  jobTimeout: "The task took too long and was stopped.",
  approvalUnsupported: "The agent asked for write approval, which is not available in Phase 1.",
  opencodeVersionUnsupported:
    "OpenCode is missing or its version is not supported. Update OpenCode and run the doctor command.",
  opencodeVersionMismatch:
    "The OpenCode version configuration does not match the installed binary. Check the version field and run doctor.",
  opencodeTransportMismatch:
    "OpenCode 2 requires the ACP transport. Set transport to auto or acp and run doctor.",
  opencodeBinaryNotFound:
    "I cannot find the OpenCode binary. Check opencodeBinary and run the doctor command.",
  opencodeHttpAuthFailed:
    "OpenCode rejected the HTTP credentials. Check the auth settings for that agent.",
  opencodeProviderLimit:
    "OpenCode reached a provider limit. Retry later and check your plan or credits.",
  opencodeFreeModelRefused:
    "OpenCode refused the free model because it may train on your data. Configure a paid model in opencode.json.",
  genericError: "Something went wrong while talking to the agent.",
  contextSwitched: "Okay, I will use {agent} from now on.",
  contextSwitchedWorkspace: "Okay, I will use {agent} in {workspace} from now on.",
  emptyAgentResponse: "The agent did not return any answer.",
};

const ES: Record<MessageKey, string> = {
  noJob: "Todavía no le has pedido nada a ningún agente.",
  jobNotFound: "No encuentro esa tarea.",
  working: "El agente sigue trabajando. Pregúntame cómo va en un momento.",
  waitMoment: "El agente todavía está trabajando. Dame un momento y vuelve a preguntar.",
  resultPending:
    "La tarea aún no ha terminado. Pregúntame por el estado o el resultado en un momento.",
  completedFallback: "El agente terminó sin una respuesta hablada. Consulta el historial de tareas.",
  failed: "La tarea ha fallado.",
  cancelled: "La tarea ha sido cancelada.",
  nothingToCancel: "No hay ninguna tarea activa que cancelar.",
  cancelDone: "Vale, he cancelado la tarea.",
  alreadyRunning: "Ya hay una tarea activa con este agente. Pregúntame cómo va.",
  pendingAck: "El agente está trabajando en ello. Pregúntame cómo va en un momento.",
  agentNotFound: "No encuentro ese agente. Revisa los alias de tu configuración.",
  workspaceNotFound: "No encuentro ese proyecto. Revisa los nombres de workspace de tu configuración.",
  ambiguous: "He encontrado más de una coincidencia. Sé más específico, por favor.",
  agentNotSpecified:
    "Dime qué agente usar, por ejemplo: dile a Claude que revise los tests.",
  policyConfirmWrite:
    "Este agente está configurado en modo confirm-write, que requiere confirmación con PIN verbal y no está disponible en la Fase 1.",
  driverNotFound: "El driver configurado no está registrado. Ejecuta el comando doctor.",
  driverStartFailed: "No he podido arrancar el agente.",
  jobTimeout: "La tarea tardó demasiado y la he detenido.",
  approvalUnsupported:
    "El agente ha pedido aprobación para escribir, y eso no está disponible en la Fase 1.",
  opencodeVersionUnsupported:
    "OpenCode no está instalado o su versión no es compatible. Actualiza OpenCode y ejecuta el comando doctor.",
  opencodeVersionMismatch:
    "La configuración de versión de OpenCode no coincide con el binario instalado. Revisa el campo version y ejecuta doctor.",
  opencodeTransportMismatch:
    "OpenCode 2 necesita el transporte ACP. Pon transport en auto o acp y ejecuta doctor.",
  opencodeBinaryNotFound:
    "No encuentro el binario de OpenCode. Revisa opencodeBinary y ejecuta el comando doctor.",
  opencodeHttpAuthFailed:
    "OpenCode ha rechazado las credenciales HTTP. Revisa la configuración auth de ese agente.",
  opencodeProviderLimit:
    "OpenCode ha alcanzado un límite del proveedor. Inténtalo más tarde y revisa tu plan o créditos.",
  opencodeFreeModelRefused:
    "OpenCode ha rechazado el modelo gratuito porque puede entrenar con tus datos. Configura un modelo de pago en opencode.json.",
  genericError: "Algo ha fallado al comunicarme con el agente.",
  contextSwitched: "Vale, a partir de ahora usaré {agent}.",
  contextSwitchedWorkspace: "Vale, a partir de ahora usaré {agent} en {workspace}.",
  emptyAgentResponse: "El agente no ha devuelto ninguna respuesta.",
};

export function message(
  locale: string,
  key: MessageKey,
  values: Record<string, string> = {}
): string {
  const table = isSpanishLocale(locale) ? ES : EN;
  let text = table[key];
  for (const [name, value] of Object.entries(values)) {
    text = text.replaceAll(`{${name}}`, value);
  }
  return text;
}

export function speechLanguage(locale: string): SupportedLocale {
  if (locale === "es-MX" || locale === "en-US" || locale === "es-ES") {
    return locale;
  }
  return isSpanishLocale(locale) ? "es-ES" : "en-US";
}
