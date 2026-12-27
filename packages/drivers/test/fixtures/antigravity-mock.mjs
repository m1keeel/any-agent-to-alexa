#!/usr/bin/env node
/* Minimal Antigravity CLI (`agy`) mock: version probe + ACP v1 server. */
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const logPath = process.env.AGY_MOCK_LOG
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

const argv = process.argv.slice(2)
log({
  event: 'spawn',
  argv,
  disableAutoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE === 'true',
})

if (process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== 'true') {
  process.stderr.write('AGY_CLI_DISABLE_AUTO_UPDATE must be true\n')
  process.exit(2)
}

if (argv.includes('--version')) {
  if (process.env.AGY_MOCK_VERSION_HANG === '1') {
    setInterval(() => undefined, 1000)
    await new Promise(() => undefined)
  } else if (process.env.AGY_MOCK_VERSION_EXIT_CODE !== undefined) {
    process.stderr.write(
      process.env.AGY_MOCK_VERSION_ERROR ?? 'agy version detection failed\n',
    )
    process.exit(
      Number.parseInt(process.env.AGY_MOCK_VERSION_EXIT_CODE, 10) || 1,
    )
  } else {
    const version = process.env.AGY_MOCK_VERSION ?? '1.5.32'
    process.stdout.write(`agy ${version}\n`)
    process.exit(0)
  }
}

if (!argv.includes('acp')) {
  process.stderr.write(`unsupported agy invocation: ${argv.join(' ')}\n`)
  process.exit(2)
}

const initMode = process.env.AGY_MOCK_INIT_MODE ?? 'valid'
const modeStyle = process.env.AGY_MOCK_MODE_STYLE ?? 'configOptions'
const modelStyle = process.env.AGY_MOCK_MODEL_STYLE ?? 'configOptions'
const groupedOptions = process.env.AGY_MOCK_GROUPED_OPTIONS === '1'
let currentMode = process.env.AGY_MOCK_INITIAL_MODE ?? 'default'
let activeModel = 'default-model'
let activeSessionId = 'agy-session-1'
let pendingPromptId = null
let permissionResolver = null

function thoughtLevelsFor(model) {
  return model === 'agy-pro' ? ['low', 'high', 'xhigh'] : ['low']
}

function optionList(options) {
  return groupedOptions ? [{ group: 'options', options }] : options
}

function configOptions() {
  const options = []
  if (modeStyle !== 'modes') {
    options.push({
      id: 'mode',
      category: 'mode',
      currentValue: currentMode,
      options: optionList([{ value: 'plan' }, { value: 'default' }]),
    })
  }
  if (modelStyle !== 'models') {
    options.push({
      id: 'model',
      category: 'model',
      currentValue: activeModel,
      options: optionList([{ value: 'default-model' }, { value: 'agy-pro' }]),
    })
  }
  options.push({
    id: 'thought_level',
    category: 'thought_level',
    currentValue: 'low',
    options: optionList(
      thoughtLevelsFor(activeModel).map((value) => ({ value })),
    ),
  })
  return options
}

function sessionPayload() {
  if (modeStyle === 'modes') {
    return {
      sessionId: activeSessionId,
      modes: {
        currentModeId: currentMode,
        availableModes: [{ id: 'plan' }, { id: 'default' }],
      },
    }
  }
  return {
    sessionId: activeSessionId,
    configOptions: configOptions(),
    ...(modelStyle === 'models'
      ? {
          models: {
            currentModelId: activeModel,
            availableModels: [{ id: 'default-model' }, { id: 'agy-pro' }],
          },
        }
      : {}),
  }
}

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

function update(payload) {
  notification('session/update', {
    sessionId: activeSessionId,
    update: payload,
  })
}

function finishPrompt(text, stopReason = 'end_turn') {
  if (pendingPromptId === null) {
    return
  }
  update({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text },
  })
  respond(pendingPromptId, { stopReason })
  pendingPromptId = null
}

function requestPermission(kind, label, toolCall = {}) {
  return new Promise((resolve) => {
    permissionResolver = resolve
    send({
      jsonrpc: '2.0',
      id: 900,
      method: 'session/request_permission',
      params: {
        sessionId: activeSessionId,
        toolCall: {
          toolCallId: 'agy-tool-1',
          kind,
          title: label,
          ...toolCall,
        },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      },
    })
  })
}

const lines = createInterface({ input: process.stdin, terminal: false })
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

  if (message.id !== undefined && message.id !== null) {
    log({ event: 'request', method: message.method, params: message.params })
  }

  if (message.method === 'initialize') {
    const base = {
      protocolVersion: 1,
      agentInfo: { name: 'Antigravity ACP Server', version: '1.5.32' },
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {}, load: {}, list: {} },
      },
    }
    if (initMode === 'non-antigravity') {
      base.agentInfo = { name: 'Other ACP Server', version: '1.5.32' }
    } else if (initMode === 'missing-load') {
      base.agentCapabilities.loadSession = false
    } else if (initMode === 'missing-resume') {
      base.agentCapabilities.sessionCapabilities = { resume: false }
    } else if (initMode === 'protocol-zero') {
      base.protocolVersion = 0
    }
    respond(message.id, base)
    return
  }

  if (message.method === 'session/new') {
    activeSessionId = 'agy-session-1'
    respond(message.id, sessionPayload())
    return
  }

  if (message.method === 'session/resume') {
    const errorCode = process.env.AGY_MOCK_RESUME_ERROR_CODE
    if (errorCode !== undefined) {
      respondError(
        message.id,
        Number.parseInt(errorCode, 10),
        process.env.AGY_MOCK_RESUME_ERROR_MESSAGE ?? 'Session not found',
      )
      return
    }
    activeSessionId = message.params?.sessionId ?? activeSessionId
    respond(message.id, sessionPayload())
    return
  }

  if (message.method === 'session/load') {
    activeSessionId = message.params?.sessionId ?? activeSessionId
    respond(message.id, sessionPayload())
    return
  }

  if (message.method === 'session/set_config_option') {
    const configId = message.params?.configId
    const value = message.params?.value
    const target = process.env.AGY_MOCK_CONFIG_TARGET
    const affectsTarget =
      target === undefined || target === '*' || target === configId
    if (affectsTarget && process.env.AGY_MOCK_EXIT_ON_CONFIG === '1') {
      process.exit(1)
    }
    if (affectsTarget && process.env.AGY_MOCK_CONFIG_ERROR_CODE !== undefined) {
      respondError(
        message.id,
        Number.parseInt(process.env.AGY_MOCK_CONFIG_ERROR_CODE, 10),
        process.env.AGY_MOCK_CONFIG_ERROR_MESSAGE ?? 'config option error',
      )
      return
    }
    if (configId === 'mode') {
      if (value === 'plan' || value === 'default') {
        currentMode = value
        respond(message.id, { configOptions: configOptions() })
      } else {
        respondError(message.id, -32602, `Invalid mode: ${String(value)}`)
      }
      return
    }
    if (configId === 'model') {
      if (
        process.env.AGY_MOCK_REJECT_MODEL === '1' ||
        (value !== 'default-model' && value !== 'agy-pro')
      ) {
        respondError(message.id, -32602, `Unknown model ID: ${String(value)}`)
        return
      }
      activeModel = value
      respond(message.id, { configOptions: configOptions() })
      return
    }
    if (
      configId === 'thought_level' ||
      configId === 'reasoning_effort' ||
      configId === 'effort'
    ) {
      if (
        process.env.AGY_MOCK_REJECT_EFFORT === '1' ||
        !thoughtLevelsFor(activeModel).includes(value)
      ) {
        respondError(message.id, -32602, `Invalid effort: ${String(value)}`)
        return
      }
      respond(message.id, { configOptions: configOptions() })
      return
    }
    respondError(
      message.id,
      -32602,
      `Unknown config option: ${String(configId)}`,
    )
    return
  }

  if (message.method === 'session/set_model') {
    const modelId = message.params?.modelId
    if (
      process.env.AGY_MOCK_REJECT_MODEL === '1' ||
      (modelId !== 'default-model' && modelId !== 'agy-pro')
    ) {
      respondError(message.id, -32602, `Unknown model ID: ${String(modelId)}`)
      return
    }
    activeModel = modelId
    respond(message.id, { configOptions: configOptions() })
    return
  }

  if (message.method === 'session/set_mode') {
    const modeId = message.params?.modeId
    if (modeId === 'plan' || modeId === 'default') {
      currentMode = modeId
      respond(message.id, {})
    } else {
      respondError(message.id, -32602, `Invalid mode: ${String(modeId)}`)
    }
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
    if (text.includes('auth rpc')) {
      respondError(message.id, -32000, 'Authentication required')
      pendingPromptId = null
      return
    }
    if (text.includes('quota notice')) {
      finishPrompt('⚠ Individual quota reached. Retry later.')
      return
    }
    if (text.includes('verify notice')) {
      finishPrompt('⚠ Account verification needed (reason:VALIDATION_REQUIRED)')
      return
    }
    if (text.includes('model notice')) {
      finishPrompt('⚠ Unknown model ID: missing-model')
      return
    }
    if (text.includes('executor notice')) {
      finishPrompt(
        '⚠ agent executor error: boom\n    at stackFrame (/secret/path.js:1:1)\n{"detail":{"raw":"secret-json"}}',
      )
      return
    }
    if (text.includes('prose notice')) {
      finishPrompt(
        '⚠ Individual quota reached\n\nThis is explanatory prose, not a provider notice.',
      )
      return
    }
    if (text.includes('unprompted write_file')) {
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'guard-write',
        title: 'Write file',
        name: 'write_file',
        rawInput: { Path: 'src/app.ts' },
        status: 'pending',
      })
      finishPrompt('Should not complete')
      return
    }
    if (text.includes('unprompted replace')) {
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'guard-replace',
        title: 'Replace file',
        name: 'replace_file_content',
        rawInput: { TargetFile: 'src/app.ts' },
        status: 'pending',
      })
      finishPrompt('Should not complete')
      return
    }
    if (text.includes('unprompted run')) {
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'guard-run',
        title: 'git status --short',
        kind: 'execute',
        rawInput: { CommandLine: 'git status --short' },
        status: 'pending',
      })
      finishPrompt('Safe command completed')
      return
    }
    if (text.includes('unprompted unsafe run')) {
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'guard-unsafe-run',
        title: 'run_command',
        kind: 'execute',
        rawInput: { CommandLine: 'rm -rf build' },
        status: 'pending',
      })
      finishPrompt('Should not complete')
      return
    }
    if (text.includes('permission safe command')) {
      const decision = await requestPermission('execute', 'run_command', {
        rawInput: { CommandLine: 'ls -la' },
      })
      finishPrompt(`Safe command decision ${decision}`)
      return
    }
    if (text.includes('permission unsafe command')) {
      const decision = await requestPermission('execute', 'run_command', {
        rawInput: { CommandLine: 'rm -rf /' },
      })
      finishPrompt(`Unsafe command decision ${decision}`)
      return
    }
    if (text.includes('tool progress')) {
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'p-exec',
        title: 'git status --short',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { CommandLine: 'git status --short' },
      })
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'p-pwd',
        title: 'pwd',
        kind: 'execute',
        status: 'in_progress',
      })
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'p-exec-raw',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { CommandLine: 'git diff --stat' },
      })
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'p-path',
        kind: 'read',
        status: 'in_progress',
        rawInput: { Path: '/repo/src/index.ts' },
      })
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'p-target',
        kind: 'read',
        status: 'in_progress',
        rawInput: { TargetFile: 'src/target.ts' },
      })
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'p-query',
        kind: 'search',
        status: 'in_progress',
        rawInput: { Query: 'TODO' },
      })
      finishPrompt('Tool progress done')
      return
    }
    if (text.includes('unprompted raw name')) {
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-guard',
        name: 'run_command',
        title: 'step: rm -rf build',
        status: 'pending',
      })
      finishPrompt('Should not complete')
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
    finishPrompt('Antigravity answer')
    return
  }

  if (message.id !== undefined && message.id !== null) {
    respondError(message.id, -32601, `Method not found: ${message.method}`)
  }
})
