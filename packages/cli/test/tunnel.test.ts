import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  detectTunnelSuggestion,
  type TunnelCommandResult,
} from '../src/setup/tunnel.js'
import { tempDir } from './helpers.js'

function result(
  overrides: Partial<TunnelCommandResult> = {},
): TunnelCommandResult {
  return { exitCode: 0, stdout: '', stderr: '', ...overrides }
}

function fakeRun(
  responses: Record<string, TunnelCommandResult>,
): (binary: string, args: string[]) => Promise<TunnelCommandResult> {
  return async (_binary, args) =>
    responses[args.join(' ')] ?? result({ exitCode: 1 })
}

const RUNNING_STATUS = JSON.stringify({
  BackendState: 'Running',
  Self: { DNSName: 'my-mac.tail1234.ts.net.' },
})

describe('detectTunnelSuggestion', () => {
  it('suggests the MagicDNS endpoint when Tailscale is running', async () => {
    const suggestion = await detectTunnelSuggestion(3456, {
      isAvailable: (binary) => binary === 'tailscale',
      run: fakeRun({
        'status --json': result({ stdout: RUNNING_STATUS }),
        'funnel status': result({
          stdout:
            'https://my-mac.tail1234.ts.net (Funnel on)\n|-- / proxy http://127.0.0.1:3456\n',
        }),
      }),
    })
    expect(suggestion).toEqual({
      kind: 'tailscale',
      suggestedEndpointUrl: 'https://my-mac.tail1234.ts.net/alexa',
      suggestedSslCertificateType: 'Trusted',
      funnelActive: true,
      startCommand: 'tailscale funnel 3456',
      cloudflareFallbackCommand:
        'cloudflared tunnel --url http://127.0.0.1:3456',
    })
  })

  it('suggests the endpoint even when Funnel is not forwarding the port', async () => {
    const suggestion = await detectTunnelSuggestion(3456, {
      isAvailable: (binary) => binary === 'tailscale',
      run: fakeRun({
        'status --json': result({ stdout: RUNNING_STATUS }),
        'funnel status': result({
          stdout: 'https://my-mac.tail1234.ts.net (Funnel on)\n',
        }),
      }),
    })
    expect(suggestion).toMatchObject({
      kind: 'tailscale',
      funnelActive: false,
      startCommand: 'tailscale funnel 3456',
    })
  })

  it('falls back to Cloudflare when Tailscale is missing', async () => {
    const suggestion = await detectTunnelSuggestion(3456, {
      isAvailable: () => false,
      run: fakeRun({}),
    })
    expect(suggestion).toEqual({
      kind: 'none',
      suggestedSslCertificateType: 'Wildcard',
      cloudflareFallbackCommand:
        'cloudflared tunnel --url http://127.0.0.1:3456',
      tailscaleFallbackCommand: 'tailscale funnel 3456',
      tailscaleInstalled: false,
    })
    expect('tailscaleState' in suggestion).toBe(false)
  })

  it('reports installed-but-stopped Tailscale with exit 0 or non-zero exit', async () => {
    const stoppedBody = JSON.stringify({
      BackendState: 'Stopped',
      Self: { DNSName: 'my-mac.tail1234.ts.net.' },
    })
    for (const exitCode of [0, 1]) {
      const stopped = await detectTunnelSuggestion(3456, {
        isAvailable: () => true,
        run: fakeRun({
          'status --json': result({ exitCode, stdout: stoppedBody }),
        }),
      })
      expect(stopped).toMatchObject({
        kind: 'none',
        tailscaleInstalled: true,
        tailscaleState: 'Stopped',
      })
    }
  })

  it('maps backend and diagnostic states when Tailscale is not running', async () => {
    const needsLogin = await detectTunnelSuggestion(3456, {
      isAvailable: () => true,
      run: fakeRun({
        'status --json': result({
          exitCode: 1,
          stdout: JSON.stringify({ BackendState: 'NeedsLogin' }),
        }),
      }),
    })
    expect(needsLogin).toMatchObject({
      kind: 'none',
      tailscaleInstalled: true,
      tailscaleState: 'NeedsLogin',
    })

    const noDns = await detectTunnelSuggestion(3456, {
      isAvailable: () => true,
      run: fakeRun({
        'status --json': result({
          stdout: JSON.stringify({ BackendState: 'Running', Self: {} }),
        }),
      }),
    })
    expect(noDns).toMatchObject({
      kind: 'none',
      tailscaleInstalled: true,
      tailscaleState: 'NoDnsName',
    })

    const stoppedMessage = await detectTunnelSuggestion(3456, {
      isAvailable: () => true,
      run: fakeRun({
        'status --json': result({
          exitCode: 1,
          stderr: 'Tailscale is stopped.',
        }),
      }),
    })
    expect(stoppedMessage).toMatchObject({
      kind: 'none',
      tailscaleInstalled: true,
      tailscaleState: 'Stopped',
    })

    const loggedOutMessage = await detectTunnelSuggestion(3456, {
      isAvailable: () => true,
      run: fakeRun({
        'status --json': result({
          exitCode: 1,
          stderr: 'Logged out. Needs login.',
        }),
      }),
    })
    expect(loggedOutMessage).toMatchObject({
      kind: 'none',
      tailscaleInstalled: true,
      tailscaleState: 'NeedsLogin',
    })

    const daemonStopped = await detectTunnelSuggestion(3456, {
      isAvailable: () => true,
      run: fakeRun({
        'status --json': result({
          exitCode: 1,
          stderr: 'failed to connect to local tailscaled',
        }),
      }),
    })
    expect(daemonStopped).toMatchObject({
      kind: 'none',
      tailscaleInstalled: true,
      tailscaleState: 'DaemonStopped',
    })

    const invalid = await detectTunnelSuggestion(3456, {
      isAvailable: () => true,
      run: fakeRun({ 'status --json': result({ stdout: 'not json' }) }),
    })
    expect(invalid).toMatchObject({
      kind: 'none',
      tailscaleInstalled: true,
      tailscaleState: 'Unknown',
    })
  })

  it.skipIf(process.platform === 'win32')(
    'runs a fake tailscale executable read-only',
    async () => {
      const dir = tempDir()
      const binary = join(dir, 'tailscale')
      writeFileSync(
        binary,
        `#!/usr/bin/env node
const args = process.argv.slice(2).join(' ')
if (args === 'status --json') {
  process.stdout.write(${JSON.stringify(RUNNING_STATUS)})
} else if (args === 'funnel status') {
  process.stdout.write('https://my-mac.tail1234.ts.net (Funnel on)\\n|-- / proxy http://127.0.0.1:3456\\n')
} else {
  process.exit(1)
}
`,
      )
      chmodSync(binary, 0o755)
      const suggestion = await detectTunnelSuggestion(3456, {
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH ?? ''}`,
        },
      })
      expect(suggestion).toMatchObject({
        kind: 'tailscale',
        suggestedEndpointUrl: 'https://my-mac.tail1234.ts.net/alexa',
        funnelActive: true,
      })
    },
  )

  it.skipIf(process.platform === 'win32')(
    'times out a hung tailscale subprocess',
    async () => {
      const dir = tempDir()
      const binary = join(dir, 'tailscale')
      writeFileSync(
        binary,
        `#!/usr/bin/env node
setInterval(() => {}, 1000)
`,
      )
      chmodSync(binary, 0o755)
      const started = Date.now()
      const suggestion = await detectTunnelSuggestion(3456, {
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH ?? ''}`,
        },
        timeoutMs: 100,
      })
      expect(suggestion.kind).toBe('none')
      expect(Date.now() - started).toBeLessThan(2000)
    },
  )
})
