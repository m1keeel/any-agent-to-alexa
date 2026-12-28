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

function requestPermission(kind, label, toolCall = {}) {
  return new Promise((resolve) => {
    permissionResolver = resolve
    send({
      jsonrpc: '2.0',
      id: 900,
      method: 'session/request_permission',
      params: {
        sessionId: activeSessionId,
        toolCall: { toolCallId: 'tool-1', kind, title: label, ...toolCall },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      },
    })
  })
}

function toolUpdate(payload) {
  notification('session/update', {
    sessionId: activeSessionId,
    update: payload,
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

    if (text.includes('readonly reuse pending read update')) {
      toolUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-pending-read',
        name: 'shell',
        title: 'shell',
        kind: 'execute',
        status: 'pending',
      })
      toolUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-pending-read',
        status: 'completed',
        kind: 'read',
        name: 'read',
        title: 'read',
        rawInput: { path: 'README.md' },
      })
      finishPrompt('Should not complete')
      return
    }
    if (text.includes('readonly reuse pending')) {
      toolUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-pending',
        name: 'shell',
        title: 'shell',
        kind: 'execute',
        status: 'pending',
      })
      toolUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-pending',
        kind: 'read',
        name: 'read',
        title: 'read',
        status: 'pending',
        rawInput: { path: 'README.md' },
      })
      finishPrompt('Should not complete')
      return
    }
    if (text.includes('readonly reuse call')) {
      toolUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-reuse',
        name: 'shell',
        title: 'shell',
        kind: 'execute',
        status: 'pending',
        rawInput: { CommandLine: 'ls -la' },
      })
      toolUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-reuse',
        name: 'shell',
        title: 'shell',
        kind: 'execute',
        status: 'pending',
      })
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
    if (text.includes('permission safe title')) {
      const decision = await requestPermission('execute', 'ls -la')
      finishPrompt(`Safe title ${decision}`)
      return
    }
    if (text.includes('permission safe shell')) {
      const decision = await requestPermission('execute', 'run_command', {
        rawInput: { CommandLine: 'ls -la' },
      })
      finishPrompt(`Safe shell ${decision}`)
      return
    }
    if (text.includes('permission unsafe shell')) {
      const decision = await requestPermission('execute', 'run_command', {
        rawInput: { CommandLine: 'rm -rf /' },
      })
      finishPrompt(`Unsafe shell ${decision}`)
      return
    }
    if (text.includes('permission safe cwd workspace')) {
      const decision = await requestPermission('execute', 'run_command', {
        rawInput: {
          CommandLine: 'ls -la',
          cwd: process.env.ACP_MOCK_WORKSPACE ?? '/ws',
        },
      })
      finishPrompt(`Permission cwd workspace ${decision}`)
      return
    }
    if (text.includes('permission safe cwd outside')) {
      const decision = await requestPermission('execute', 'run_command', {
        rawInput: { CommandLine: 'ls -la', cwd: '/etc' },
      })
      finishPrompt(`Permission cwd outside ${decision}`)
      return
    }
    if (text.includes('permission safe cwd ssh')) {
      const decision = await requestPermission('execute', 'run_command', {
        rawInput: { CommandLine: 'ls -la', cwd: '/Users/mikel/.ssh' },
      })
      finishPrompt(`Permission cwd ssh ${decision}`)
      return
    }
    if (text.includes('permission safe cwd ask')) {
      const decision = await requestPermission('execute', 'run_command', {
        rawInput: { CommandLine: 'ls -la', cwd: '/Users/mikel/.ask' },
      })
      finishPrompt(`Permission cwd ask ${decision}`)
      return
    }
    if (text.includes('permission safe cwd capital outside')) {
      const decision = await requestPermission('execute', 'run_command', {
        rawInput: { CommandLine: 'ls -la', Cwd: '/etc' },
      })
      finishPrompt(`Permission cwd capital ${decision}`)
      return
    }
    if (text.includes('permission safe cwd traversal')) {
      const decision = await requestPermission('execute', 'run_command', {
        rawInput: { CommandLine: 'ls -la', cwd: '../outside' },
      })
      finishPrompt(`Permission cwd traversal ${decision}`)
      return
    }
    if (text.includes('permission safe cwd home')) {
      const decision = await requestPermission('execute', 'run_command', {
        rawInput: { CommandLine: 'ls -la', cwd: '~/.ssh' },
      })
      finishPrompt(`Permission cwd home ${decision}`)
      return
    }
    if (text.includes('readonly safe shell')) {
      toolUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-safe-shell',
        name: 'shell',
        title: 'shell',
        kind: 'execute',
        status: 'pending',
        rawInput: { CommandLine: 'ls -la' },
      })
      finishPrompt('Safe shell completed')
      return
    }
    if (text.includes('readonly unsafe shell')) {
      toolUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-unsafe-shell',
        name: 'shell',
        title: 'shell',
        kind: 'execute',
        status: 'pending',
        rawInput: { CommandLine: 'rm -rf /' },
      })
      return
    }
    if (text.includes('readonly safe cwd workspace')) {
      toolUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-safe-cwd-workspace',
        name: 'shell',
        title: 'ls -la',
        kind: 'execute',
        status: 'pending',
        rawInput: {
          CommandLine: 'ls -la',
          cwd: process.env.ACP_MOCK_WORKSPACE ?? '/ws',
        },
      })
      finishPrompt('Safe cwd workspace completed')
      return
    }
    if (text.includes('readonly safe cwd outside')) {
      toolUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-safe-cwd-outside',
        name: 'shell',
        title: 'ls -la',
        kind: 'execute',
        status: 'pending',
        rawInput: { CommandLine: 'ls -la', cwd: '/etc' },
      })
      return
    }
    if (text.includes('readonly safe cwd ssh')) {
      toolUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-safe-cwd-ssh',
        name: 'shell',
        title: 'ls -la',
        kind: 'execute',
        status: 'pending',
        rawInput: { CommandLine: 'ls -la', cwd: '/Users/mikel/.ssh' },
      })
      return
    }
    if (text.includes('readonly safe cwd ask')) {
      toolUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-safe-cwd-ask',
        name: 'shell',
        title: 'ls -la',
        kind: 'execute',
        status: 'pending',
        rawInput: { CommandLine: 'ls -la', cwd: '/Users/mikel/.ask' },
      })
      return
    }
    if (text.includes('readonly safe cwd capital outside')) {
      toolUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-safe-cwd-capital',
        name: 'shell',
        title: 'ls -la',
        kind: 'execute',
        status: 'pending',
        rawInput: { CommandLine: 'ls -la', Cwd: '/etc' },
      })
      return
    }
    if (text.includes('readonly safe cwd input outside')) {
      toolUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-safe-cwd-input',
        name: 'shell',
        title: 'ls -la',
        kind: 'execute',
        status: 'pending',
        input: { cwd: '/etc' },
        rawInput: { CommandLine: 'ls -la' },
      })
      return
    }
    if (text.includes('readonly safe cwd args outside')) {
      toolUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-safe-cwd-args',
        name: 'shell',
        title: 'ls -la',
        kind: 'execute',
        status: 'pending',
        args: { cwd: '/etc' },
        rawInput: { CommandLine: 'ls -la' },
      })
      return
    }
    if (text.includes('two-phase write')) {
      toolUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'call_write_1',
        name: 'write',
        title: 'write',
        kind: 'edit',
        status: 'pending',
        locations: [],
        rawInput: {},
      })
      toolUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_write_1',
        status: 'in_progress',
        kind: 'edit',
        title: 'write',
        locations: [{ path: '/tmp/aata-opencode-probe/notas.txt' }],
        rawInput: { path: 'notas.txt', content: 'hola mundo\n' },
      })
      finishPrompt('Write target done')
      return
    }
    if (text.includes('two-phase edit')) {
      toolUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'call_edit_1',
        name: 'edit',
        title: 'edit',
        kind: 'edit',
        status: 'pending',
        locations: [],
        rawInput: {},
      })
      toolUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_edit_1',
        status: 'in_progress',
        kind: 'edit',
        title: 'edit',
        locations: [{ path: '/tmp/aata-opencode-probe/notas.txt' }],
        rawInput: { path: 'notas.txt', oldString: 'a', newString: 'b' },
      })
      finishPrompt('Edit target done')
      return
    }
    if (text.includes('two-phase read')) {
      toolUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'call_read_1',
        name: 'read',
        title: 'read',
        kind: 'read',
        status: 'pending',
        locations: [],
        rawInput: {},
      })
      toolUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_read_1',
        status: 'in_progress',
        kind: 'read',
        title: 'read',
        locations: [{ path: '/tmp/aata-opencode-probe/hello.txt' }],
        rawInput: { filePath: 'hello.txt' },
      })
      finishPrompt('Read target done')
      return
    }
    if (text.includes('two-phase env')) {
      toolUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'call_env_1',
        name: 'write',
        title: 'write',
        kind: 'edit',
        status: 'pending',
        locations: [],
        rawInput: {},
      })
      toolUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_env_1',
        status: 'in_progress',
        kind: 'edit',
        title: 'write',
        locations: [{ path: '/tmp/aata-opencode-probe/.env' }],
        rawInput: { path: '.env', content: 'SECRET=1\n' },
      })
      finishPrompt('Env write done')
      return
    }
    if (text.includes('two-phase shell')) {
      toolUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'call_518275e46ddd4474a36e0955',
        name: 'shell',
        title: 'shell',
        kind: 'execute',
        status: 'pending',
        locations: [{ path: '/tmp/aata-opencode-probe' }],
        rawInput: { cwd: '/tmp/aata-opencode-probe' },
      })
      toolUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_518275e46ddd4474a36e0955',
        status: 'in_progress',
        kind: 'execute',
        title: 'ls -la',
        locations: [{ path: '/tmp/aata-opencode-probe' }],
        rawInput: { command: 'ls -la', cwd: '/tmp/aata-opencode-probe' },
      })
      finishPrompt('Shell target done')
      return
    }
    if (text.includes('readonly shell cwd leak')) {
      const workspace = process.env.ACP_MOCK_WORKSPACE ?? '/ws'
      toolUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-safe-before-cwd-leak',
        name: 'shell',
        title: 'shell',
        kind: 'execute',
        status: 'pending',
        rawInput: { CommandLine: 'ls -la', cwd: workspace },
      })
      toolUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-shell-cwd-leak',
        name: 'shell',
        title: 'shell',
        kind: 'execute',
        status: 'pending',
        locations: [{ path: workspace }],
        rawInput: { cwd: workspace },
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
