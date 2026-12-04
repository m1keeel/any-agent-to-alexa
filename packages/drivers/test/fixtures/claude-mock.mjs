#!/usr/bin/env node
/* Mock Claude Code CLI used by driver tests. Emits stream-json NDJSON. */
const mode = process.env.MOCK_CLAUDE_MODE ?? 'success'
const args = process.argv.slice(2)

if (args.includes('--version')) {
  process.stdout.write('1.0.0 (mock)\n')
  process.exit(0)
}

const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`)

if (process.env.MOCK_CLAUDE_ECHO_ARGS === '1') {
  send({ type: 'result', result: JSON.stringify(args) })
  process.exit(0)
}

if (mode === 'hang') {
  const timer = setInterval(() => {}, 1000)
  process.on('SIGTERM', () => {
    clearInterval(timer)
    process.exit(0)
  })
} else if (mode === 'exit') {
  setTimeout(() => {
    process.stderr.write('fatal: mock failure\n')
    process.exit(3)
  }, 20)
} else {
  setTimeout(() => {
    send({ type: 'system', session_id: 'mock-session' })
  }, 10)
  setTimeout(() => {
    send({
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } },
        ],
      },
    })
  }, 20)
  setTimeout(() => {
    send({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'All good.' }] },
    })
  }, 30)
  setTimeout(() => {
    if (mode === 'error') {
      send({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        result: 'boom',
      })
    } else {
      send({ type: 'result', result: 'All good.', session_id: 'mock-session' })
    }
  }, 40)
}
