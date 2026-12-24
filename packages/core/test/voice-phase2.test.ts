import { describe, expect, it, vi } from 'vitest'
import {
  VoiceFormatter,
  classifyToolCategory,
  formatToolProgressSpeech,
  sanitizeProgressSummary,
  type LlmSummarizerConfig,
} from '../src/index.js'

const LONG_TEXT =
  'This is a deliberately long answer that exceeds the minimum character threshold ' +
  'because voice assistants should not read an entire technical report aloud. ' +
  'It contains many details about files, tests and commands that are not useful ' +
  'to hear in full, so the optional LLM summarizer should compress it into one ' +
  'short and natural sentence for the speaker.'

function llmConfig(
  overrides: Partial<LlmSummarizerConfig> = {},
): LlmSummarizerConfig {
  return {
    enabled: true,
    baseUrl: 'https://llm.example/v1',
    apiKey: 'test-key',
    apiKeyEnv: 'OPENAI_API_KEY',
    model: 'voice-model',
    timeoutMs: 300,
    minCharsForLlm: 240,
    ...overrides,
  }
}

describe('formatToolProgressSpeech', () => {
  it.each([
    ['bash', 'running a terminal command'],
    ['read_file', 'reading project files'],
    ['edit', 'editing code'],
    ['grep', 'searching the project'],
    ['webfetch', 'checking the web'],
    ['think', 'analyzing the plan'],
  ])('classifies %s as localized progress', (toolName, fragment) => {
    expect(classifyToolCategory(toolName, undefined)).not.toBe('other')
    expect(
      formatToolProgressSpeech({
        locale: 'en-US',
        agentDisplayName: 'Claude',
        toolName,
        progressSummary: null,
        toolCallCount: 1,
      }),
    ).toContain(fragment)
  })

  it('uses Spanish templates', () => {
    expect(
      formatToolProgressSpeech({
        locale: 'es-ES',
        agentDisplayName: 'Claude',
        toolName: 'bash',
        progressSummary: null,
        toolCallCount: 1,
      }),
    ).toBe('Claude está ejecutando un comando en la terminal')
    expect(
      formatToolProgressSpeech({
        locale: 'es-ES',
        agentDisplayName: 'Claude',
        toolName: 'desconocida',
        progressSummary: null,
        toolCallCount: 4,
      }),
    ).toBe('Claude está usando desconocida (lleva 4 pasos).')
  })

  it('classifies from the progress summary when the tool name is absent', () => {
    expect(classifyToolCategory(undefined, 'Editing files')).toBe('edit')
    expect(classifyToolCategory(null, 'Searching the repo')).toBe('search')
    expect(classifyToolCategory(null, 'Running pytest')).toBe('terminal')
    expect(classifyToolCategory(null, 'Fetching the docs')).toBe('web')
    expect(classifyToolCategory(undefined, undefined)).toBe('other')
  })

  it('falls back to a clean generic tool label', () => {
    expect(
      formatToolProgressSpeech({
        locale: 'en-US',
        agentDisplayName: 'Hermes',
        toolName: 'mcp__custom_tool',
        progressSummary: null,
        toolCallCount: 1,
      }),
    ).toBe('Hermes is using mcp__custom_tool')
    expect(
      formatToolProgressSpeech({
        locale: 'en-US',
        agentDisplayName: 'Hermes',
        toolName: null,
        progressSummary: null,
        toolCallCount: 1,
      }),
    ).toBe('Hermes is using tool')
  })

  it('adds the localized step suffix only after the first step', () => {
    expect(
      formatToolProgressSpeech({
        locale: 'en-US',
        agentDisplayName: 'Claude',
        toolName: 'grep',
        progressSummary: null,
        toolCallCount: 1,
      }),
    ).not.toContain('steps so far')
    expect(
      formatToolProgressSpeech({
        locale: 'en-US',
        agentDisplayName: 'Claude',
        toolName: 'grep',
        progressSummary: null,
        toolCallCount: 3,
      }),
    ).toBe('Claude is searching the project (3 steps so far).')
  })
})

describe('sanitizeProgressSummary', () => {
  const workspace = '/tmp/aata-onboarding-test/workspace'

  it('shortens traversal paths inside the workspace to workspace-relative paths', () => {
    expect(
      sanitizeProgressSummary(
        'File ../../../../tmp/aata-onboarding-test/workspace/notas.txt',
        workspace,
      ),
    ).toBe('File notas.txt')
    expect(
      sanitizeProgressSummary(
        'File ../../../../tmp/aata-onboarding-test/workspace/src/app.ts',
        workspace,
      ),
    ).toBe('File src/app.ts')
    expect(
      sanitizeProgressSummary(
        'File ../../../../tmp/aata-onboarding-test/workspace/src/app.ts.',
        workspace,
      ),
    ).toBe('File src/app.ts.')
  })

  it('falls back to the basename when the workspace is unknown or outside', () => {
    expect(
      sanitizeProgressSummary(
        'File ../../../../tmp/aata-onboarding-test/workspace/notas.txt',
      ),
    ).toBe('File notas.txt')
    expect(
      sanitizeProgressSummary(
        'File ../../../../tmp/aata-onboarding-test/workspace/notas.txt',
        '/Users/me/other-workspace',
      ),
    ).toBe('File notas.txt')
  })

  it('preserves trailing punctuation, prefixes and non-path text', () => {
    expect(
      sanitizeProgressSummary(
        'edit: ../../../../tmp/aata-onboarding-test/workspace/notas.txt, done.',
        workspace,
      ),
    ).toBe('edit: notas.txt, done.')
    expect(
      sanitizeProgressSummary('File ../../a/x.ts) and ../../b/y.ts; finished.'),
    ).toBe('File x.ts) and y.ts; finished.')
    expect(sanitizeProgressSummary('Running tests')).toBe('Running tests')
  })

  it('handles Windows-style traversal paths', () => {
    expect(sanitizeProgressSummary('File ..\\..\\src\\app.ts')).toBe(
      'File app.ts',
    )
    expect(
      sanitizeProgressSummary(
        'File ..\\..\\Users\\me\\workspace\\src\\app.ts',
        'C:\\Users\\me\\workspace',
      ),
    ).toBe('File src\\app.ts')
    expect(
      sanitizeProgressSummary(
        'File ..\\..\\other\\notes.txt',
        'C:\\Users\\me\\workspace',
      ),
    ).toBe('File notes.txt')
  })

  it('matches Windows drive letters case-insensitively and rejects mismatched or missing drives', () => {
    expect(
      sanitizeProgressSummary(
        'Edit D:\\workspace\\src\\app.ts',
        'd:\\workspace',
      ),
    ).toBe('Edit src\\app.ts')
    expect(
      sanitizeProgressSummary('Edit D:\\workspace\\file.txt', 'D:\\workspace'),
    ).toBe('Edit file.txt')
    expect(
      sanitizeProgressSummary(
        'Edit D:\\workspace\\src\\app.ts',
        'C:\\workspace',
      ),
    ).toBe('Edit D:\\workspace\\src\\app.ts')
    expect(
      sanitizeProgressSummary('Edit D:\\workspace\\file.txt', 'C:\\workspace'),
    ).toBe('Edit D:\\workspace\\file.txt')
    expect(
      sanitizeProgressSummary('Edit D:\\workspace\\src\\app.ts', '/workspace'),
    ).toBe('Edit D:\\workspace\\src\\app.ts')
  })

  it('shortens absolute paths inside the workspace and preserves other absolute paths', () => {
    expect(
      sanitizeProgressSummary(
        'Edit /tmp/aata-onboarding-test/workspace/src/app.ts',
        workspace,
      ),
    ).toBe('Edit src/app.ts')
    expect(sanitizeProgressSummary('read: /repo/src/index.ts', workspace)).toBe(
      'read: /repo/src/index.ts',
    )
    expect(sanitizeProgressSummary('Edit /etc/nginx/nginx.conf')).toBe(
      'Edit /etc/nginx/nginx.conf',
    )
  })
})

describe('VoiceFormatter Level 1 (LLM)', () => {
  it('skips the LLM for short prose and pre-formatted summaries', async () => {
    const fetchImpl = vi.fn()
    const formatter = new VoiceFormatter({
      llmSummarizer: llmConfig(),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })

    expect(
      await formatter.formatForSpeechAsync('Short answer.', undefined, 'en-US'),
    ).toBe('Short answer.')
    expect(
      await formatter.formatForSpeechAsync(
        LONG_TEXT,
        'Already summarized.',
        'en-US',
      ),
    ).toBe('Already summarized.')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('does not call the LLM when disabled or not configured', async () => {
    const fetchImpl = vi.fn()
    const disabled = new VoiceFormatter({
      llmSummarizer: llmConfig({ enabled: false }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    expect(
      await disabled.formatForSpeechAsync(LONG_TEXT, undefined, 'en-US'),
    ).toBe(disabled.formatForSpeech(LONG_TEXT, undefined, 'en-US'))
    const unconfigured = new VoiceFormatter({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    expect(
      await unconfigured.formatForSpeechAsync(LONG_TEXT, undefined, 'en-US'),
    ).toBe(unconfigured.formatForSpeech(LONG_TEXT, undefined, 'en-US'))
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('calls the OpenAI-compatible endpoint and formats the completion', async () => {
    let capturedUrl = ''
    let capturedInit: RequestInit | undefined
    const fetchImpl = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        capturedUrl = String(url)
        capturedInit = init
        return new Response(
          JSON.stringify({
            choices: [
              { message: { content: '**Tests pass.** Everything is green.' } },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    )
    const formatter = new VoiceFormatter({
      llmSummarizer: llmConfig({ baseUrl: 'https://llm.example/v1/' }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })

    const spoken = await formatter.formatForSpeechAsync(
      LONG_TEXT,
      undefined,
      'en-US',
    )
    expect(spoken).toBe('Tests pass. Everything is green.')
    expect(capturedUrl).toBe('https://llm.example/v1/chat/completions')
    expect(capturedInit?.method).toBe('POST')
    const headers = capturedInit?.headers as Record<string, string>
    expect(headers['Authorization']).toBe('Bearer test-key')
    const body = JSON.parse(String(capturedInit?.body)) as {
      model: string
      temperature: number
      max_tokens: number
      messages: Array<{ role: string; content: string }>
    }
    expect(body.model).toBe('voice-model')
    expect(body.temperature).toBe(0.2)
    expect(body.max_tokens).toBe(180)
    expect(body.messages[0]?.role).toBe('system')
    expect(body.messages[0]?.content).toContain('read aloud')
    expect(body.messages[1]?.role).toBe('user')
    expect(body.messages[1]?.content.length).toBeLessThanOrEqual(8000)
  })

  it('falls back to Level 0 on HTTP 500, empty completions and network errors', async () => {
    const level0 = new VoiceFormatter().formatForSpeech(
      LONG_TEXT,
      undefined,
      'en-US',
    )

    const failing = new VoiceFormatter({
      llmSummarizer: llmConfig(),
      fetchImpl: (async () =>
        new Response('nope', { status: 500 })) as unknown as typeof fetch,
    })
    expect(
      await failing.formatForSpeechAsync(LONG_TEXT, undefined, 'en-US'),
    ).toBe(level0)

    const empty = new VoiceFormatter({
      llmSummarizer: llmConfig(),
      fetchImpl: (async () =>
        new Response(JSON.stringify({ choices: [] }), {
          status: 200,
        })) as unknown as typeof fetch,
    })
    expect(
      await empty.formatForSpeechAsync(LONG_TEXT, undefined, 'en-US'),
    ).toBe(level0)

    const network = new VoiceFormatter({
      llmSummarizer: llmConfig(),
      fetchImpl: (async () => {
        throw new Error('connection refused')
      }) as unknown as typeof fetch,
    })
    expect(
      await network.formatForSpeechAsync(LONG_TEXT, undefined, 'en-US'),
    ).toBe(level0)
  })

  it('falls back to Level 0 when the LLM exceeds its timeout', async () => {
    const level0 = new VoiceFormatter().formatForSpeech(
      LONG_TEXT,
      undefined,
      'en-US',
    )
    const formatter = new VoiceFormatter({
      llmSummarizer: llmConfig({ timeoutMs: 300 }),
      fetchImpl: (() =>
        new Promise<Response>(() => undefined)) as unknown as typeof fetch,
    })
    const started = Date.now()
    const spoken = await formatter.formatForSpeechAsync(
      LONG_TEXT,
      undefined,
      'en-US',
    )
    expect(spoken).toBe(level0)
    expect(Date.now() - started).toBeGreaterThanOrEqual(250)
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('resolves the API key from apiKeyEnv and omits authorization when absent', async () => {
    const captured: Array<Record<string, string>> = []
    const fetchImpl = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        captured.push(init?.headers as Record<string, string>)
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'Ok.' } }] }),
          {
            status: 200,
          },
        )
      },
    )
    const formatter = new VoiceFormatter({
      llmSummarizer: llmConfig({ apiKey: undefined, apiKeyEnv: 'MY_KEY' }),
      env: { MY_KEY: 'from-env' },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    await formatter.formatForSpeechAsync(LONG_TEXT, undefined, 'en-US')
    expect(captured[0]?.['Authorization']).toBe('Bearer from-env')

    const noKey = new VoiceFormatter({
      llmSummarizer: llmConfig({ apiKey: undefined, apiKeyEnv: 'MISSING' }),
      env: {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    await noKey.formatForSpeechAsync(LONG_TEXT, undefined, 'en-US')
    expect(captured[1]?.['Authorization']).toBeUndefined()
  })
})
