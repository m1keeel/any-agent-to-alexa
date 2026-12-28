#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const logPath = process.env.ACP_POOL_LOG
function log(entry) {
  if (logPath !== undefined && logPath !== '') {
    appendFileSync(logPath, `${JSON.stringify(entry)}\n`)
  }
}

log({ event: 'spawn', pid: process.pid })

const lines = createInterface({ input: process.stdin, terminal: false })
let activeSessionId = `session-${process.pid}`
let pendingPromptId = null

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}
function respond(id, result) {
  send({ jsonrpc: '2.0', id, result })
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

lines.on('line', (line) => {
  if (line.trim() === '') {
    return
  }
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  if (message.method === 'initialize') {
    log({ event: 'initialize', id: message.id, pid: process.pid })
    respond(message.id, {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: true },
      },
    })
    return
  }
  if (message.method === 'session/new') {
    activeSessionId = `session-${process.pid}`
    log({ event: 'session/new', sessionId: activeSessionId })
    respond(message.id, { sessionId: activeSessionId })
    return
  }
  if (
    message.method === 'session/resume' ||
    message.method === 'session/load'
  ) {
    activeSessionId = message.params?.sessionId ?? activeSessionId
    log({ event: message.method, sessionId: activeSessionId })
    respond(message.id, {})
    return
  }
  if (message.method === 'session/prompt') {
    const text = message.params?.prompt?.[0]?.text ?? ''
    log({ event: 'session/prompt', text, pid: process.pid })
    if (message.params?.sessionId !== activeSessionId) {
      send({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32002, message: 'unknown session' },
      })
      return
    }
    if (text.includes('reuse pending stub')) {
      pendingPromptId = message.id
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-pending',
          name: 'shell',
          title: 'shell',
          kind: 'execute',
          status: 'pending',
          rawInput: { cwd: process.cwd() },
        },
      })
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-pending',
          kind: 'read',
          name: 'read',
          title: 'read',
          status: 'pending',
          rawInput: { path: 'README.md' },
        },
      })
      finishPrompt('Should not complete')
      return
    }
    if (text.includes('title unresolved stub')) {
      pendingPromptId = message.id
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-title-unresolved',
          name: 'shell',
          title: 'shell: rm -rf /',
          kind: 'execute',
          status: 'pending',
          rawInput: { cwd: process.cwd() },
        },
      })
      finishPrompt('Should not complete')
      return
    }
    if (text.includes('unresolved stub')) {
      pendingPromptId = message.id
      notification('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-unresolved',
          name: 'shell',
          title: 'shell',
          kind: 'execute',
          status: 'pending',
          rawInput: { cwd: process.cwd() },
        },
      })
      finishPrompt('Should not complete')
      return
    }
    if (text.includes('hang')) {
      pendingPromptId = message.id
      return
    }
    if (text.includes('slow')) {
      pendingPromptId = message.id
      setTimeout(() => {
        finishPrompt('slow done')
      }, 150)
      return
    }
    if (text.includes('error')) {
      send({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32603, message: 'mock prompt error' },
      })
      return
    }
    pendingPromptId = message.id
    finishPrompt(`pong ${text}`)
    return
  }
  if (message.id !== undefined) {
    send({
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32601, message: `Method not found: ${message.method}` },
    })
  }
})
