#!/usr/bin/env node
/* Minimal OpenCode 2.x ACP agent over newline-delimited JSON-RPC stdio. */
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const logPath = process.env.OPENCODE_ACP_MOCK_LOG
function log(entry) {
  if (logPath === undefined) {
    return
  }
  try {
    appendFileSync(logPath, `${JSON.stringify(entry)}\n`)
  } catch {
    // Logging is best-effort in tests.
  }
}

const envLogPath = process.env.OPENCODE_ACP_MOCK_ENV_LOG
if (envLogPath !== undefined) {
  try {
    appendFileSync(
      envLogPath,
      `${JSON.stringify({
        event: 'env',
        OPENCODE_CONFIG_CONTENT: process.env.OPENCODE_CONFIG_CONTENT ?? null,
      })}\n`,
    )
  } catch {
    // Logging is best-effort in tests.
  }
}

if (process.argv.includes('--version')) {
  process.stdout.write('2.0.14\n')
  process.exit(0)
}

if (
  process.argv.includes('acp') &&
  (process.env.OPENCODE_CLIENT !== 'acp' ||
    process.env.OPENCODE_ENABLE_QUESTION_TOOL !== 'false')
) {
  process.stderr.write('missing mandatory OpenCode ACP environment\n')
  process.exit(2)
}

const lines = createInterface({ input: process.stdin, terminal: false })
let pendingPromptId = null
let activeSessionId = 'oc2-session'
let permissionResolver = null

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function respond(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function respondError(id, code, message, data) {
  send({
    jsonrpc: '2.0',
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  })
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

function requestPermission(kind, label, toolCall = {}) {
  return new Promise((resolve) => {
    permissionResolver = resolve
    send({
      jsonrpc: '2.0',
      id: 901,
      method: 'session/request_permission',
      params: {
        sessionId: activeSessionId,
        toolCall: { toolCallId: 'tool-oc2', kind, title: label, ...toolCall },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      },
    })
  })
}

function mockWorkspace() {
  return (
    process.env.OPENCODE_ACP_MOCK_WORKSPACE ??
    '/Users/mikel/any-agent-alexa-voice-lab'
  )
}

async function runGatedSafeShell(toolCallId) {
  const workspace = mockWorkspace()
  notification('session/update', {
    sessionId: activeSessionId,
    update: {
      sessionUpdate: 'tool_call',
      toolCallId,
      name: 'shell',
      title: 'shell',
      kind: 'execute',
      status: 'pending',
      locations: [{ path: workspace }],
      rawInput: { cwd: workspace },
    },
  })
  notification('session/update', {
    sessionId: activeSessionId,
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: 'in_progress',
      rawInput: { command: 'ls -la', cwd: workspace },
    },
  })
  const decision = await requestPermission('execute', 'shell', {
    toolCallId,
    name: 'shell',
    rawInput: { command: 'ls -la', cwd: workspace },
  })
  notification('session/update', {
    sessionId: activeSessionId,
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: 'completed',
    },
  })
  finishPrompt(`OpenCode gated shell ${decision}`)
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
    if (message.id === 901 && permissionResolver !== null) {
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
        sessionCapabilities: { resume: false },
      },
    })
    return
  }

  if (message.method === 'session/load') {
    // OpenCode 2.x refuses a session from another folder with -32602 and the
    // requested session/cwd echoed in error.data.
    respondError(message.id, -32602, 'Session belongs to another folder', {
      sessionId: message.params?.sessionId,
      cwd: message.params?.cwd,
    })
    return
  }

  if (message.method === 'session/set_mode') {
    log({ event: 'request', method: message.method, params: message.params })
    respond(message.id, {})
    return
  }

  if (message.method === 'session/new') {
    activeSessionId = 'oc2-session'
    respond(message.id, {
      sessionId: activeSessionId,
      configOptions: [
        {
          id: 'mode',
          category: 'mode',
          currentValue: 'build',
          options: [{ value: 'plan' }, { value: 'build' }],
        },
      ],
    })
    return
  }

  if (message.method === 'session/set_config_option') {
    log({ event: 'request', method: message.method, params: message.params })
    if (
      message.params?.configId === 'mode' &&
      message.params?.value !== 'plan' &&
      message.params?.value !== 'build'
    ) {
      respondError(message.id, -32602, 'Invalid mode')
      return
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
    pendingPromptId = message.id
    const text = message.params?.prompt?.[0]?.text ?? ''

    if (text.includes('hang')) {
      return
    }
    if (text.includes('stopreason quota')) {
      respond(message.id, {
        stopReason: 'error',
        error: { errorName: 'provider.quota', message: 'Quota exceeded' },
      })
      pendingPromptId = null
      return
    }
    if (text.includes('quota')) {
      respondError(message.id, -32603, 'provider.rate-limit', {
        service: 'session',
        errorName: 'provider.rate-limit',
      })
      pendingPromptId = null
      return
    }
    if (text.includes('free')) {
      respondError(
        message.id,
        -32603,
        'Internal error: Free models may train on request data. Turn on "Allow free endpoints that train on request data".',
        { service: 'session', errorName: 'provider.free-limit' },
      )
      pendingPromptId = null
      return
    }
    if (text.includes('ratelimit')) {
      respond(message.id, { stopReason: 'rate_limit' })
      pendingPromptId = null
      return
    }
    if (text.includes('retry')) {
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'session_info_update',
          _meta: {
            'opencode/retry': {
              attempt: 1,
              error: {
                type: 'provider.rate-limit',
                message: 'retry scheduled',
              },
            },
          },
        },
      })
      // Unknown OpenCode notifications and updates must be ignored safely.
      notification('opencode/session/child_update', {
        sessionId: activeSessionId,
      })
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'opencode/compaction',
          _meta: { status: 'started' },
        },
      })
      finishPrompt('Retried successfully')
      return
    }
    if (text.includes('tool sequence')) {
      // Exact OpenCode 2.4.x sequence observed on a real Echo session.
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_1',
          name: 'shell',
          title: 'shell',
          kind: 'execute',
          status: 'pending',
          locations: [{ path: '/Users/mikel/any-agent-alexa-voice-lab' }],
          rawInput: { cwd: '/Users/mikel/any-agent-alexa-voice-lab' },
        },
      })
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_1',
          status: 'in_progress',
          kind: 'execute',
          title: 'ls -la',
          rawInput: {
            command: 'ls -la',
            cwd: '/Users/mikel/any-agent-alexa-voice-lab',
          },
        },
      })
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_1',
          status: 'completed',
        },
      })
      finishPrompt('Tool sequence done')
      return
    }
    if (text.includes('readonly shell permission then unsafe')) {
      const workspace = mockWorkspace()
      const toolCallId = 'call-shell-permission-then-unsafe'
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId,
          name: 'shell',
          title: 'shell',
          kind: 'execute',
          status: 'pending',
          locations: [{ path: workspace }],
          rawInput: { cwd: workspace },
        },
      })
      const decision = await requestPermission('execute', 'shell', {
        toolCallId,
        name: 'shell',
        rawInput: { command: 'ls -la', cwd: workspace },
      })
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: 'in_progress',
          rawInput: { command: 'cat .env', cwd: workspace },
        },
      })
      finishPrompt(`OpenCode gated shell ${decision}`)
      return
    }
    if (text.includes('readonly shell multi unresolved')) {
      const workspace = mockWorkspace()
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-multi-safe',
          name: 'shell',
          title: 'shell',
          kind: 'execute',
          status: 'pending',
          locations: [{ path: workspace }],
          rawInput: { cwd: workspace },
        },
      })
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-multi-unresolved',
          name: 'shell',
          title: 'shell',
          kind: 'execute',
          status: 'pending',
          locations: [{ path: workspace }],
          rawInput: { cwd: workspace },
        },
      })
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-multi-safe',
          status: 'in_progress',
          rawInput: { command: 'ls -la', cwd: workspace },
        },
      })
      finishPrompt('Should not complete')
      return
    }
    if (text.includes('readonly shell multi unsafe')) {
      const workspace = mockWorkspace()
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-multi-safe',
          name: 'shell',
          title: 'shell',
          kind: 'execute',
          status: 'pending',
          locations: [{ path: workspace }],
          rawInput: { cwd: workspace },
        },
      })
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-multi-unsafe',
          name: 'shell',
          title: 'shell',
          kind: 'execute',
          status: 'pending',
          locations: [{ path: workspace }],
          rawInput: { cwd: workspace },
        },
      })
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-multi-safe',
          status: 'in_progress',
          rawInput: { command: 'ls -la', cwd: workspace },
        },
      })
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-multi-unsafe',
          status: 'in_progress',
          rawInput: { command: 'cat .env', cwd: workspace },
        },
      })
      return
    }
    if (text.includes('readonly shell unresolved terminal')) {
      const workspace = mockWorkspace()
      const toolCallId = 'call-shell-unresolved-terminal'
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId,
          name: 'shell',
          title: 'shell',
          kind: 'execute',
          status: 'pending',
          locations: [{ path: workspace }],
          rawInput: { cwd: workspace },
        },
      })
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: 'completed',
        },
      })
      return
    }
    if (text.includes('readonly shell unresolved')) {
      const workspace = mockWorkspace()
      const toolCallId = 'call-shell-unresolved'
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId,
          name: 'shell',
          title: 'shell',
          kind: 'execute',
          status: 'pending',
          locations: [{ path: workspace }],
          rawInput: { cwd: workspace },
        },
      })
      finishPrompt('Should not complete')
      return
    }
    if (text.includes('readonly shell title unresolved')) {
      const workspace = mockWorkspace()
      const toolCallId = 'call-shell-title-unresolved'
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId,
          name: 'shell',
          title: 'shell: rm -rf /',
          kind: 'execute',
          status: 'pending',
          locations: [{ path: workspace }],
          rawInput: { cwd: workspace },
        },
      })
      finishPrompt('Should not complete')
      return
    }
    if (text.includes('readonly shell no id')) {
      const workspace = mockWorkspace()
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call',
          name: 'shell',
          title: 'shell',
          kind: 'execute',
          status: 'pending',
          locations: [{ path: workspace }],
          rawInput: { cwd: workspace },
        },
      })
      return
    }
    if (text.includes('readonly shell permission')) {
      const workspace = mockWorkspace()
      const toolCallId = 'call-shell-permission'
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId,
          name: 'shell',
          title: 'shell',
          kind: 'execute',
          status: 'pending',
          locations: [{ path: workspace }],
          rawInput: { cwd: workspace },
        },
      })
      const decision = await requestPermission('execute', 'shell', {
        toolCallId,
        name: 'shell',
        rawInput: { command: 'ls -la', cwd: workspace },
      })
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: 'completed',
        },
      })
      finishPrompt(`OpenCode gated shell ${decision}`)
      return
    }
    if (text.includes('readonly shell unsafe')) {
      const workspace = mockWorkspace()
      const command = process.env.OPENCODE_ACP_MOCK_COMMAND ?? 'cat .env'
      const cwd = process.env.OPENCODE_ACP_MOCK_CWD ?? workspace
      const toolCallId = 'call-shell-unsafe'
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId,
          name: 'shell',
          title: 'shell',
          kind: 'execute',
          status: 'pending',
          locations: [{ path: workspace }],
          rawInput: { cwd: workspace },
        },
      })
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: 'in_progress',
          rawInput: { command, cwd },
        },
      })
      const decision = await requestPermission('execute', 'shell', {
        toolCallId,
        name: 'shell',
        rawInput: { command, cwd },
      })
      finishPrompt(`OpenCode gated shell ${decision}`)
      return
    }
    if (text.includes('readonly shell cwd')) {
      await runGatedSafeShell('call-shell-cwd')
      return
    }
    if (text.includes('readonly write')) {
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-write',
          name: 'write',
          title: 'Write file',
          kind: 'edit',
          status: 'pending',
        },
      })
      return
    }
    if (text.includes('readonly delete')) {
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-delete',
          name: 'delete',
          title: 'Delete file',
          kind: 'delete',
          status: 'pending',
        },
      })
      return
    }
    if (text.includes('readonly move')) {
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-move',
          name: 'rename',
          title: 'Move file',
          kind: 'move',
          status: 'pending',
        },
      })
      return
    }
    if (text.includes('readonly shell')) {
      await runGatedSafeShell('call-shell')
      return
    }
    if (text.includes('write')) {
      const decision = await requestPermission('edit', 'Edit file')
      finishPrompt(`OpenCode decision ${decision}`)
      return
    }

    finishPrompt('OpenCode 2 answer')
    return
  }

  if (message.id !== undefined) {
    respondError(message.id, -32601, `Method not found: ${message.method}`)
  }
})
