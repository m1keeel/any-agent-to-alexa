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
    'Hola, soy tu puente de agentes. Puedes decir: dile a Claude que revise los tests, o pregunta cuál es el estado.',
  welcomeReprompt: 'Di: dile a Claude que revise los tests.',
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
    'Por ejemplo: dile a Claude que revise los tests, o dime qué archivos hay. Di salir para cerrar.',
  switchEmpty: 'Dime a qué agente o proyecto quieres cambiar.',
  switchEmptyReprompt:
    'Por ejemplo: cambia a Claude, o usa el proyecto backend.',
  newConversation:
    'He empezado una conversación nueva y he olvidado la tarea anterior. ¿Qué quieres preguntar?',
  help: 'Puedes decir: dile a Claude que revise los tests, dime qué archivos hay, o ahora crea una lista de tareas. También puedes cambiar de agente, iniciar una conversación nueva, preguntar cómo va, pedir el resultado, cancelar la tarea, o di salir para cerrar.',
  helpReprompt:
    'Prueba con: dile a Claude que revise los tests, o dime qué archivos hay.',
  goodbye: 'Hasta luego.',
  fallback:
    'No te he entendido. Empieza con una frase como: dile a Claude que revise los tests, o dime qué archivos hay. Di salir para cerrar.',
  fallbackReprompt:
    'Por ejemplo: dile a Claude que revise los tests, o dime qué archivos hay.',
  confirmPinEmpty:
    'No he entendido el PIN. Di: confirmo con pin, seguido de tu código de cuatro dígitos.',
  confirmPinReprompt: 'Por ejemplo: confirmo con pin uno dos tres cuatro.',
  genericError: 'Lo siento, ha ocurrido un error al procesar la petición.',
  unauthorized: 'No estás autorizado para usar este skill.',
  statusNoJob: 'Todavía no hay ninguna tarea.',
}

const EN: SpeechStrings = {
  welcome:
    'Hi, I am your agent bridge. You can say: tell Claude to check the tests, or ask what the status is.',
  welcomeReprompt: 'Say: tell Claude to check the tests.',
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
    'For example: tell Claude to check the tests, or tell me what files exist. Say stop or close to end the call.',
  switchEmpty: 'Tell me which agent or project to switch to.',
  switchEmptyReprompt:
    'For example: switch to Claude, or use the backend project.',
  newConversation:
    'I started a new conversation and forgot the previous task. What would you like to ask?',
  help: 'You can say: tell Claude to check the tests, tell me what files exist, or now create a task list. You can also switch agents, start a new conversation, ask how it is going, read the result, cancel the task, or say stop or close to end the call.',
  helpReprompt:
    'Try: tell Claude to check the tests, or tell me what files exist.',
  goodbye: 'Goodbye.',
  fallback:
    'I did not understand. Start with a phrase like: tell Claude to check the tests, or tell me what files exist. Say stop or close to end the call.',
  fallbackReprompt:
    'For example: tell Claude to check the tests, or tell me what files exist.',
  confirmPinEmpty:
    'I did not catch the PIN. Say: confirm with pin, followed by your four digit code.',
  confirmPinReprompt: 'For example: confirm with pin one two three four.',
  genericError: 'Sorry, something went wrong while processing the request.',
  unauthorized: 'You are not authorized to use this skill.',
  statusNoJob: 'There is no task yet.',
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
