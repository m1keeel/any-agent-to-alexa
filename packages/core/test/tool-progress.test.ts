import { describe, expect, it } from 'vitest'
import {
  formatToolProgressSpeech,
  message,
  sanitizeProgressTarget,
} from '../src/index.js'

describe('sanitizeProgressTarget', () => {
  it.each([
    ['/Users/me/repo/src/app.ts', 'app.ts'],
    ['src/components/Button.tsx', 'Button.tsx'],
    ['C:\\repo\\src\\index.ts', 'index.ts'],
    ['"src/file.ts",', 'file.ts'],
    ['Makefile', 'Makefile'],
  ])('extracts a safe file basename from %s', (raw, expected) => {
    expect(sanitizeProgressTarget('file', raw)).toBe(expected)
  })

  it.each([
    '.env',
    '/repo/.env',
    '/repo/.env.local',
    '.npmrc',
    '/home/me/.netrc',
    '/home/me/.ssh/id_rsa',
    'id_rsa.pub',
    'id_ed25519',
    'cert.pem',
    'server.key',
    'bundle.p12',
    'client_secret.json',
    'api_token.txt',
    'credentials.yaml',
    'password.txt',
    'private-key.pem',
    'private_key.txt',
  ])('rejects sensitive filename %s', (raw) => {
    expect(sanitizeProgressTarget('file', raw)).toBeUndefined()
  })

  it('strips URL queries and fragments from file targets', () => {
    expect(
      sanitizeProgressTarget('file', '/repo/src/app.ts?token=secret#frag'),
    ).toBe('app.ts')
  })

  it('caps file targets at 40 characters', () => {
    const longName = `${'a'.repeat(60)}.ts`
    expect(sanitizeProgressTarget('file', longName)).toHaveLength(40)
  })

  it.each([
    ['pnpm test --watch', 'pnpm test'],
    ['git status', 'git status'],
    ['gh pr view 12', 'gh pr'],
    ['git --version', 'git'],
    ['/usr/local/bin/pnpm lint', 'pnpm lint'],
    ['FOO=bar BAZ="x y" npx vitest run --token=abc', 'vitest'],
    ['cd /tmp/repo && git status && rm -rf /', 'git status'],
    ['bash -c "pnpm test --token=secret"', 'pnpm test'],
    ['cmd /c "pnpm test"', 'pnpm test'],
    ['cmd.exe /c "git status"', 'git status'],
    ['pytest -q /Users/me/secret', 'pytest'],
    ['curl -H "Authorization: Bearer abc" https://example.com?token=x', 'curl'],
  ])('extracts safe command target from %s', (raw, expected) => {
    expect(sanitizeProgressTarget('command', raw)).toBe(expected)
  })

  it.each([
    '',
    '   ',
    '--flag',
    'https://example.com/path?token=secret',
    'FOO=bar',
  ])('rejects unsafe command %j', (raw) => {
    expect(sanitizeProgressTarget('command', raw)).toBeUndefined()
  })

  it.each([
    ['https://www.Example.com:8443/docs?token=secret#x', 'example.com'],
    ['http://docs.example.com/path', 'docs.example.com'],
  ])('extracts a clean host from %s', (raw, expected) => {
    expect(sanitizeProgressTarget('host', raw)).toBe(expected)
  })

  it.each([
    '',
    'not a url',
    'ftp://example.com',
    'https://user:pass@example.com/path',
    'http://127.0.0.1:3000/x',
    'http://[::1]:3000/',
  ])('rejects unsafe host %j', (raw) => {
    expect(sanitizeProgressTarget('host', raw)).toBeUndefined()
  })
})

describe('formatToolProgressSpeech progressDetail', () => {
  const base = {
    locale: 'en-US',
    agentDisplayName: 'Claude',
    toolName: 'edit',
    progressSummary: 'Editing files',
    toolCallCount: 1,
  }

  it('speaks only generic working text when progressDetail is off', () => {
    expect(
      formatToolProgressSpeech({
        ...base,
        progressDetail: 'off',
        targetKind: 'file',
        target: 'app.ts',
      }),
    ).toBe(message('en-US', 'working'))
    expect(
      formatToolProgressSpeech({
        ...base,
        locale: 'es-ES',
        progressDetail: 'off',
        targetKind: 'file',
        target: 'app.ts',
      }),
    ).toBe(message('es-ES', 'working'))
  })

  it('ignores targets when progressDetail is general', () => {
    expect(
      formatToolProgressSpeech({
        ...base,
        progressDetail: 'general',
        targetKind: 'file',
        target: 'app.ts',
      }),
    ).toBe('Claude is editing code')
  })

  it('uses localized smart templates for safe targets', () => {
    expect(
      formatToolProgressSpeech({
        ...base,
        progressDetail: 'smart',
        targetKind: 'file',
        target: 'app.ts',
      }),
    ).toBe('Claude is editing app.ts')
    expect(
      formatToolProgressSpeech({
        ...base,
        toolName: 'read_file',
        progressSummary: 'Reading files',
        progressDetail: 'smart',
        targetKind: 'file',
        target: 'README.md',
      }),
    ).toBe('Claude is reading README.md')
    expect(
      formatToolProgressSpeech({
        ...base,
        toolName: 'bash',
        progressSummary: 'Running command',
        progressDetail: 'smart',
        targetKind: 'command',
        target: 'pnpm test --watch',
      }),
    ).toBe('Claude is running commands with pnpm test')
    expect(
      formatToolProgressSpeech({
        ...base,
        toolName: 'webfetch',
        progressSummary: 'Fetching docs',
        progressDetail: 'smart',
        targetKind: 'host',
        target: 'https://www.example.com/docs?token=secret',
      }),
    ).toBe('Claude is checking example.com')
    expect(
      formatToolProgressSpeech({
        ...base,
        locale: 'es-ES',
        progressDetail: 'smart',
        targetKind: 'file',
        target: '/repo/.env',
      }),
    ).toBe('Claude está editando código')
    expect(
      formatToolProgressSpeech({
        ...base,
        locale: 'es-ES',
        progressDetail: 'smart',
        targetKind: 'file',
        target: '/repo/src/app.ts',
      }),
    ).toBe('Claude está editando app.ts')
  })

  it('never speaks paths or secrets from an unknown tool label', () => {
    expect(
      formatToolProgressSpeech({
        ...base,
        toolName: null,
        progressSummary: '/Users/me/secret/.env --token=abc',
        progressDetail: 'smart',
        targetKind: null,
        target: null,
      }),
    ).toBe('Claude is using tool')
  })

  it('falls back to general category speech for sensitive targets', () => {
    expect(
      formatToolProgressSpeech({
        ...base,
        progressDetail: 'smart',
        targetKind: 'file',
        target: '/repo/.env',
      }),
    ).toBe('Claude is editing code')
  })
})
