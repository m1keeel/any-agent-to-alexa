export interface SpeechStrings {
  welcome: string;
  welcomeReprompt: string;
  askEmpty: string;
  askEmptyReprompt: string;
  switchEmpty: string;
  switchEmptyReprompt: string;
  newConversation: string;
  help: string;
  helpReprompt: string;
  goodbye: string;
  fallback: string;
  fallbackReprompt: string;
  confirmPinStub: string;
  genericError: string;
  unauthorized: string;
  statusNoJob: string;
}

const ES: SpeechStrings = {
  welcome:
    "Hola, soy tu puente de agentes. Puedes decir: dile a Claude que revise los tests, o pregunta cuál es el estado.",
  welcomeReprompt: "Di: dile a Claude que revise los tests.",
  askEmpty: "No he entendido la petición. Dime qué quieres preguntarle al agente.",
  askEmptyReprompt: "Por ejemplo: dile a Claude que cuáles son las pull requests abiertas.",
  switchEmpty: "Dime a qué agente o proyecto quieres cambiar.",
  switchEmptyReprompt: "Por ejemplo: cambia a Claude, o usa el proyecto backend.",
  newConversation:
    "He empezado una conversación nueva y he olvidado la tarea anterior. ¿Qué quieres preguntar?",
  help:
    "Puedes decir: dile a Claude que revise los tests, pregunta a OpenCode cómo van las tareas, cambia a Claude, nueva conversación, cómo va, léeme el resultado, o cancela la tarea.",
  helpReprompt: "Prueba con: dile a Claude que revise los tests.",
  goodbye: "Hasta luego.",
  fallback:
    "No te he entendido. Empieza con frases como: dile a Claude que, o pregunta a OpenCode.",
  fallbackReprompt: "Por ejemplo: dile a Claude que revise los tests.",
  confirmPinStub:
    "La confirmación con PIN verbal llegará en la Fase 2. En la Fase 1, los agentes de escritura están bloqueados.",
  genericError: "Lo siento, ha ocurrido un error al procesar la petición.",
  unauthorized: "No estás autorizado para usar este skill.",
  statusNoJob: "Todavía no hay ninguna tarea.",
};

const EN: SpeechStrings = {
  welcome:
    "Hi, I am your agent bridge. You can say: tell Claude to check the tests, or ask what the status is.",
  welcomeReprompt: "Say: tell Claude to check the tests.",
  askEmpty: "I did not catch the request. Tell me what to ask the agent.",
  askEmptyReprompt: "For example: ask Claude to list the open pull requests.",
  switchEmpty: "Tell me which agent or project to switch to.",
  switchEmptyReprompt: "For example: switch to Claude, or use the backend project.",
  newConversation:
    "I started a new conversation and forgot the previous task. What would you like to ask?",
  help:
    "You can say: tell Claude to check the tests, ask OpenCode how it is going, switch to Claude, start a new conversation, what is the status, read me the result, or cancel the task.",
  helpReprompt: "Try: tell Claude to check the tests.",
  goodbye: "Goodbye.",
  fallback: "I did not understand. Start with phrases like: tell Claude to, or ask OpenCode.",
  fallbackReprompt: "For example: tell Claude to check the tests.",
  confirmPinStub:
    "Verbal PIN confirmation arrives in Phase 2. In Phase 1, write-capable agents are blocked.",
  genericError: "Sorry, something went wrong while processing the request.",
  unauthorized: "You are not authorized to use this skill.",
  statusNoJob: "There is no task yet.",
};

export function stringsForLocale(locale: string): SpeechStrings {
  return locale.toLowerCase().startsWith("es") ? ES : EN;
}
