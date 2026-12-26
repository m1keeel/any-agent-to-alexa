#!/usr/bin/env node
/* Minimal ACP v1 agent over newline-delimited JSON-RPC stdio, for tests. */
import { createInterface } from 'node:readline'

const lines = createInterface({ input: process.stdin, terminal: false })
const replayMode = process.env.ACP_MOCK_REPLAY === '1'
let pendingPromptId = null
let activeSessionId = 'session-1'
let permissionResolver = null

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function respond(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function respondError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

function notification(method, params) {
  send({ jsonrpc: '2.0', method, params })
}

function finishPrompt(text, stopReason = 'end_turn') {
  if (pendingPromptId === null) {
    return
  }
  notification('session/update', {
    sessionId: activeSessionId,
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text },
    },
  })
  respond(pendingPromptId, { stopReason })
  pendingPromptId = null
}

function requestPermission(kind, label) {
  return new Promise((resolve) => {
    permissionResolver = resolve
    send({
      jsonrpc: '2.0',
      id: 900,
      method: 'session/request_permission',
      params: {
        sessionId: activeSessionId,
        toolCall: { toolCallId: 'tool-1', kind, title: label },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      },
    })
  })
}

lines.on('line', async (line) => {
  if (line.trim() === '') {
    return
  }
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }

  if (message.method === undefined) {
    if (message.id === 900 && permissionResolver !== null) {
      const resolver = permissionResolver
      permissionResolver = null
      resolver(
        message.result?.outcome?.optionId ??
          message.result?.outcome?.outcome ??
          'none',
      )
    }
    return
  }

  if (message.method === 'initialize') {
    respond(message.id, {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        // Replay mode models agents that can load history but cannot resume
        // without replaying it. Default mode keeps the resume capability.
        sessionCapabilities: replayMode
          ? {}
          : process.env.ACP_MOCK_OBJECT_RESUME === '1'
            ? { resume: {} }
            : { resume: true },
      },
    })
    return
  }

  if (message.method === 'session/new') {
    activeSessionId = 'session-1'
    respond(message.id, {
      sessionId: activeSessionId,
      ...(process.env.ACP_MOCK_CONFIG_OPTIONS === '1'
        ? {
            configOptions: [
              {
                id: 'mode',
                category: 'mode',
                currentValue: 'default',
                options: [{ value: 'plan' }, { value: 'default' }],
              },
              {
                id: 'model',
                category: 'model',
                currentValue: 'default-model',
                options: [{ value: 'default-model' }, { value: 'pro' }],
              },
              {
                id: 'thought_level',
                category: 'thought_level',
                currentValue: 'low',
                options: [{ value: 'low' }],
              },
            ],
          }
        : {}),
    })
    return
  }

  if (message.method === 'session/set_config_option') {
    if (
      message.params?.configId === 'model' &&
      process.env.ACP_MOCK_REJECT_MODEL === '1'
    ) {
      respondError(message.id, -32602, 'Unknown model ID')
    } else {
      respond(message.id, {})
    }
    return
  }

  if (message.method === 'session/set_mode') {
    respond(message.id, {})
    return
  }

  if (
    message.method === 'session/resume' ||
    message.method === 'session/load'
  ) {
    activeSessionId = message.params?.sessionId ?? activeSessionId
    if (replayMode && message.method === 'session/load') {
      // Reproduce agents that replay prior history before answering
      // `session/load`; the driver must ignore it until `session/prompt`.
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'OLD_RESPONSE_MUST_NOT_APPEAR' },
        },
      })
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'replayed-tool',
          title: 'REPLAYED_TOOL_MUST_NOT_APPEAR',
          kind: 'search',
          status: 'pending',
        },
      })
    }
    respond(message.id, {})
    return
  }

  if (message.method === 'session/cancel') {
    if (pendingPromptId !== null) {
      respond(pendingPromptId, { stopReason: 'cancelled' })
      pendingPromptId = null
    }
    setTimeout(() => process.exit(0), 10)
    return
  }

  if (message.method === 'session/prompt') {
    if (message.params?.sessionId !== activeSessionId) {
      respondError(message.id, -32002, 'unknown session')
      return
    }
    pendingPromptId = message.id
    const text = message.params.prompt?.[0]?.text ?? ''

    if (text.includes('hang')) {
      return
    }
    if (text.includes('rpc auth')) {
      respondError(message.id, -32000, 'Authentication required')
      pendingPromptId = null
      return
    }
    if (text.includes('rpc quota')) {
      respondError(message.id, -32603, 'Quota exceeded')
      pendingPromptId = null
      return
    }
    if (text.includes('error')) {
      respondError(message.id, -32603, 'mock prompt error')
      pendingPromptId = null
      return
    }
    if (text.includes('maxtokens')) {
      respond(message.id, { stopReason: 'max_tokens' })
      pendingPromptId = null
      return
    }

    if (text.includes('readonly raw name')) {
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-guard',
          name: 'bash',
          title: 'step: rm -rf build',
          status: 'pending',
        },
      })
      return
    }
    if (text.includes('readonly edit') || text.includes('readonly shell')) {
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-guard',
          ...(text.includes('readonly edit')
            ? { name: 'write', title: 'Write file', kind: 'edit' }
            : { name: 'shell', title: 'shell', kind: 'execute' }),
          status: 'pending',
        },
      })
      return
    }
    if (text.includes('write')) {
      const decision = await requestPermission('edit', 'Edit file')
      finishPrompt(`Decision ${decision}`)
      return
    }
    if (text.includes('read')) {
      const decision = await requestPermission('read', 'Read file')
      finishPrompt(`Read decision ${decision}`)
      return
    }
    if (text.includes('resume')) {
      finishPrompt('Resumed session')
      return
    }
    if (text.includes('target file')) {
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-target-file',
          title: 'Read file',
          kind: 'read',
          locations: [{ path: '/repo/src/app.ts' }],
        },
      })
      finishPrompt('Read target file')
      return
    }
    if (text.includes('target command')) {
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-target-command',
          title: 'Run command',
          kind: 'execute',
          rawInput: { command: 'pnpm test --token=secret' },
        },
      })
      finishPrompt('Ran target command')
      return
    }

    if (text.includes('traversal progress')) {
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'traversal-1',
          title:
            process.env.ACP_MOCK_TRAVERSAL_SUMMARY ??
            'File ../../../../tmp/aata-onboarding-test/workspace/notas.txt',
          kind: 'edit',
        },
      })
      finishPrompt('Traversal handled')
      return
    }
    if (text.includes('traversal permission')) {
      const decision = await requestPermission(
        'edit',
        process.env.ACP_MOCK_TRAVERSAL_SUMMARY ??
          'File ../../../../tmp/aata-onboarding-test/workspace/notas.txt',
      )
      finishPrompt(`Decision ${decision}`)
      return
    }

    notification('session/update', {
      sessionId: activeSessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-0',
        title: 'Searching',
        kind: 'search',
      },
    })
    finishPrompt('Hello from ACP')
    return
  }

  if (message.id !== undefined) {
    respondError(message.id, -32601, `Method not found: ${message.method}`)
  }
})
