import { afterEach, describe, expect, it } from 'vitest'
import {
  dialogStrings,
  getRegisteredLocales,
  registerVoiceLocale,
  unregisterVoiceLocale,
} from '@any-agent-alexa/core'
import { stringsForLocale, type SpeechStrings } from '../src/index.js'

const BUILTIN_LOCALE_TAGS = new Set(['en', 'es'])

afterEach(() => {
  for (const locale of getRegisteredLocales()) {
    if (!BUILTIN_LOCALE_TAGS.has(locale)) {
      unregisterVoiceLocale(locale)
    }
  }
})

const ES: SpeechStrings = {
  welcome:
    'Hola, soy tu puente de agentes. Puedes decir: dile a {agent} que revise los tests, o pregunta cuál es el estado.',
  welcomeReprompt: 'Di: dile a {agent} que revise los tests.',
  welcomeLiveAgent: '{agent} en línea. Te escucho.',
  welcomeLiveNoAgent: '¿Con qué agente quieres hablar?',
  welcomeLiveNoAgentReprompt: 'Dime con qué agente quieres hablar.',
  liveReprompt: 'Te escucho.',
  waitingReprompt: 'Puedes decir sigue esperando, o cancela la tarea.',
  confirmNewSessionReprompt:
    'Di sí para empezar una sesión nueva, o no para mantener la anterior.',
  pendingContinuePrompt: '¿Seguimos esperando?',
  newAgentSessionStarted: 'Listo, sesión nueva con {agent}. Te escucho.',
  existingAgentSessionKept:
    'Perfecto, seguimos con la sesión anterior de {agent}. Te escucho.',
  stopWaiting:
    'Vale, dejo la tarea en segundo plano. Pregúntame cuando quieras.',
  followupDeclined:
    'De acuerdo. Dime si necesitas algo más, o di salir para cerrar.',
  yesUtterance: 'Sí',
  noUtterance: 'No',
  askEmpty:
    'No he entendido la petición. Dime qué quieres preguntarle al agente.',
  askEmptyReprompt:
    'Por ejemplo: dile a {agent} que revise los tests, o dime qué archivos hay. Di salir para cerrar.',
  switchEmpty: 'Dime a qué agente o proyecto quieres cambiar.',
  switchEmptyReprompt:
    'Por ejemplo: cambia a {agent}, o usa el proyecto backend.',
  newConversation:
    'He empezado una conversación nueva y he olvidado la tarea anterior. ¿Qué quieres preguntar?',
  help: 'Puedes decir: dile a {agent} que revise los tests, dime qué archivos hay, o ahora crea una lista de tareas. También puedes cambiar de agente, iniciar una conversación nueva, preguntar cómo va, pedir el resultado, cancelar la tarea, o di salir para cerrar.',
  helpReprompt:
    'Prueba con: dile a {agent} que revise los tests, o dime qué archivos hay.',
  goodbye: 'Hasta luego.',
  fallback:
    'No te he entendido. Empieza con una frase como: dile a {agent} que revise los tests, o dime qué archivos hay. Di salir para cerrar.',
  fallbackReprompt:
    'Por ejemplo: dile a {agent} que revise los tests, o dime qué archivos hay.',
  confirmPinEmpty:
    'No he entendido el PIN. Di: confirmo con pin, seguido de tu código de cuatro dígitos.',
  confirmPinReprompt: 'Por ejemplo: confirmo con pin uno dos tres cuatro.',
  genericError: 'Lo siento, ha ocurrido un error al procesar la petición.',
  unauthorized: 'No estás autorizado para usar este skill.',
  statusNoJob: 'Todavía no hay ninguna tarea.',
  chooseAgentPrompt:
    '¿A qué agente quieres cambiar? {options}. Dime el nombre o el número.',
  chooseWorkspacePrompt:
    '¿A qué proyecto quieres cambiar? {options}. Dime el nombre o el número.',
  chooseAgentNotFoundPrompt:
    'No reconocí ese agente. Tienes disponibles: {options}. Dime el nombre o el número.',
  chooseWorkspaceNotFoundPrompt:
    'No reconocí ese proyecto. Tienes disponibles: {options}. Dime el nombre o el número.',
  chooseContextKindPrompt:
    '¿Querías cambiar de agente o de proyecto? Di cambia de agente o cambia de proyecto.',
  chooseSingleAgentConfirm: '¿Quieres cambiar al agente {target}?',
  chooseSingleWorkspaceConfirm: '¿Quieres cambiar al proyecto {target}?',
  chooseAlreadyOnlyAgent: '{target} es tu único agente habilitado.',
  chooseAlreadyOnlyWorkspace: '{target} es tu único proyecto configurado.',
  chooseNoAgents: 'No hay ningún agente habilitado en la configuración.',
  chooseNoWorkspaces: 'Todavía no hay proyectos configurados.',
  chooseReprompt:
    'Dime el nombre o el número: {options}. O di no para cancelar.',
  chooseInvalidOption:
    'No reconocí esa opción. {options}. Dime el nombre o el número.',
  confirmActionSwitchAgent: '¿Quisiste cambiar al agente {target}? Di sí o no.',
  confirmActionSwitchWorkspace:
    '¿Quisiste cambiar al proyecto {target}? Di sí o no.',
  confirmActionSwitchBoth:
    '¿Quisiste cambiar a {agent} en {workspace}? Di sí o no.',
  confirmActionCancelJob: '¿Quieres cancelar la tarea activa? Di sí o no.',
  confirmActionNewConversation:
    '¿Quieres empezar una conversación nueva? Di sí o no.',
  confirmActionReprompt: 'Solo dime sí o no.',
  confirmActionDeclined: 'De acuerdo, no hago ese cambio. Te escucho.',
  fallbackContextHint:
    'No te he entendido. Puedes decir: cambia de agente, cambia de proyecto, cómo va, o haz una pregunta empezando por dime o dile a.',
  fallbackWaitingHint:
    'No te he entendido. La tarea sigue en curso. Puedes decir cómo va, sigue esperando, o cancela la tarea.',
}

const EN: SpeechStrings = {
  welcome:
    'Hi, I am your agent bridge. You can say: tell {agent} to check the tests, or ask what the status is.',
  welcomeReprompt: 'Say: tell {agent} to check the tests.',
  welcomeLiveAgent: '{agent} is on the line. Go ahead.',
  welcomeLiveNoAgent: 'Which agent would you like to talk to?',
  welcomeLiveNoAgentReprompt: 'Tell me which agent you would like to talk to.',
  liveReprompt: 'Go ahead.',
  waitingReprompt: 'You can say keep waiting, or cancel the task.',
  confirmNewSessionReprompt:
    'Say yes to start a new session, or no to keep the previous one.',
  pendingContinuePrompt: 'Should I keep waiting?',
  newAgentSessionStarted: 'Okay, new session with {agent}. Go ahead.',
  existingAgentSessionKept:
    'Okay, we will keep the previous {agent} session. Go ahead.',
  stopWaiting:
    'Okay, I will leave the task in the background. Ask me whenever you like.',
  followupDeclined:
    'Okay. Let me know if you need anything else, or say stop or close to end the call.',
  yesUtterance: 'Yes',
  noUtterance: 'No',
  askEmpty: 'I did not catch the request. Tell me what to ask the agent.',
  askEmptyReprompt:
    'For example: tell {agent} to check the tests, or tell me what files exist. Say stop or close to end the call.',
  switchEmpty: 'Tell me which agent or project to switch to.',
  switchEmptyReprompt:
    'For example: switch to {agent}, or use the backend project.',
  newConversation:
    'I started a new conversation and forgot the previous task. What would you like to ask?',
  help: 'You can say: tell {agent} to check the tests, tell me what files exist, or now create a task list. You can also switch agents, start a new conversation, ask how it is going, read the result, cancel the task, or say stop or close to end the call.',
  helpReprompt:
    'Try: tell {agent} to check the tests, or tell me what files exist.',
  goodbye: 'Goodbye.',
  fallback:
    'I did not understand. Start with a phrase like: tell {agent} to check the tests, or tell me what files exist. Say stop or close to end the call.',
  fallbackReprompt:
    'For example: tell {agent} to check the tests, or tell me what files exist.',
  confirmPinEmpty:
    'I did not catch the PIN. Say: confirm with pin, followed by your four digit code.',
  confirmPinReprompt: 'For example: confirm with pin one two three four.',
  genericError: 'Sorry, something went wrong while processing the request.',
  unauthorized: 'You are not authorized to use this skill.',
  statusNoJob: 'There is no task yet.',
  chooseAgentPrompt:
    'Which agent would you like to switch to? {options}. Say the name or the number.',
  chooseWorkspacePrompt:
    'Which project would you like to switch to? {options}. Say the name or the number.',
  chooseAgentNotFoundPrompt:
    'I did not recognize that agent. Available agents: {options}. Say the name or the number.',
  chooseWorkspaceNotFoundPrompt:
    'I did not recognize that project. Available projects: {options}. Say the name or the number.',
  chooseContextKindPrompt:
    'Did you want to switch agents or switch projects? Say switch agent or switch project.',
  chooseSingleAgentConfirm: 'Do you want to switch to {target}?',
  chooseSingleWorkspaceConfirm: 'Do you want to switch to project {target}?',
  chooseAlreadyOnlyAgent: '{target} is your only enabled agent.',
  chooseAlreadyOnlyWorkspace: '{target} is your only configured project.',
  chooseNoAgents: 'There are no enabled agents configured.',
  chooseNoWorkspaces: 'There are no projects configured yet.',
  chooseReprompt: 'Say the name or number: {options}. Or say no to cancel.',
  chooseInvalidOption:
    'I did not match that option. {options}. Say the name or the number.',
  confirmActionSwitchAgent:
    'Did you mean to switch to {target}? Say yes or no.',
  confirmActionSwitchWorkspace:
    'Did you mean to switch to project {target}? Say yes or no.',
  confirmActionSwitchBoth:
    'Did you mean to switch to {agent} in {workspace}? Say yes or no.',
  confirmActionCancelJob:
    'Do you want to cancel the active task? Say yes or no.',
  confirmActionNewConversation:
    'Do you want to start a new conversation? Say yes or no.',
  confirmActionReprompt: 'Just say yes or no.',
  confirmActionDeclined: 'Okay, I will not do that. Go ahead.',
  fallbackContextHint:
    'I did not understand. You can say: switch agent, switch project, how is it going, or ask a question starting with tell me or ask.',
  fallbackWaitingHint:
    'I did not understand. The task is still running. You can say how is it going, keep waiting, or cancel the task.',
}

const CASES: Array<[locale: string, expected: SpeechStrings]> = [
  ['es-ES', ES],
  ['es-MX', ES],
  ['es-US', ES],
  ['es-AR', ES],
  ['es_MX', ES],
  ['en-US', EN],
  ['en-GB', EN],
  ['ja-JP', EN],
  ['', EN],
]

describe('stringsForLocale', () => {
  it.each(CASES)(
    'returns the expected dialog strings for %j',
    (locale, expected) => {
      expect(stringsForLocale(locale)).toEqual(expected)
    },
  )

  it('delegates to the core voice catalog', () => {
    registerVoiceLocale('pt', {
      dialog: { welcome: 'Olá, sou a tua ponte de agentes.' },
    })

    const strings = stringsForLocale('pt-BR')
    expect(strings.welcome).toBe('Olá, sou a tua ponte de agentes.')
    expect(strings.help).toBe(EN.help)
    expect(strings).toBe(dialogStrings('pt-BR'))
  })
})
