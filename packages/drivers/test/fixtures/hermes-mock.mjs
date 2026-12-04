#!/usr/bin/env node
/* Minimal Hermes ACP mock: answers `acp --version` and a tiny ACP session. */
import { createInterface } from 'node:readline'

const argv = process.argv.slice(2)
if (
  process.env.HERMES_REQUIRE_TOKEN === '1' &&
  process.env.HERMES_TEST_TOKEN === undefined
) {
  process.stderr.write('missing HERMES_TEST_TOKEN\n')
  process.exit(1)
}
if (argv.includes('--version')) {
  process.stdout.write(
    `hermes ${process.env.HERMES_MOCK_VERSION ?? '0.24.1'}\n`,
  )
  process.exit(0)
}

const lines = createInterface({ input: process.stdin, terminal: false })
let pendingPromptId = null

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}
function respond(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

lines.on('line', (line) => {
  if (line.trim() === '') return
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }

  if (message.method === 'initialize') {
    respond(message.id, {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: false,
        sessionCapabilities: { resume: true },
      },
    })
    return
  }
  if (message.method === 'session/new') {
    respond(message.id, { sessionId: 'hermes-session' })
    return
  }
  if (message.method === 'session/prompt') {
    pendingPromptId = message.id
    const text = message.params?.prompt?.[0]?.text ?? ''
    const update = (payload) =>
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: 'hermes-session', update: payload },
      })
    update({
      sessionUpdate: 'tool_call',
      toolCallId: 't1',
      title: 'terminal: pytest -q',
      kind: 'execute',
    })
    if (text.includes('noprovider')) {
      update({
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: '⚠️ Hermes is not connected to any AI provider yet.',
        },
      })
    } else {
      update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Hermes answer' },
      })
    }
    respond(pendingPromptId, { stopReason: 'end_turn' })
    pendingPromptId = null
  }
})
