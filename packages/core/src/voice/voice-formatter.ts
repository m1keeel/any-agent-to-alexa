import type { LlmSummarizerConfig } from '../config/index.js'
import type { VoiceConfig } from '../config/index.js'
import type { SecurityMode } from '../contracts/index.js'
import { formatterText, formatterValue, message } from './messages.js'

export interface VoiceFormatterOptions {
  maxSpokenChars?: number
  maxSentences?: number
  llmSummarizer?: LlmSummarizerConfig
  env?: NodeJS.ProcessEnv
  /** Injectable fetch implementation for offline tests. */
  fetchImpl?: typeof fetch
}

/**
 * Deterministic (Level 0) voice formatter with an optional Level-1 LLM
 * summarizer. Level 0 strips markdown, code, long URLs and raw file paths,
 * then clamps the answer to a short spoken summary while the full text remains
 * in the job history. Level 1 can compress verbose answers but always falls
 * back to Level 0 on any error or timeout.
 */
export class VoiceFormatter {
  private readonly maxSpokenChars: number
  private readonly maxSentences: number
  private readonly llmConfig: LlmSummarizerConfig | undefined
  private readonly env: NodeJS.ProcessEnv
  private readonly fetchImpl: typeof fetch

  constructor(options: VoiceFormatterOptions = {}) {
    this.maxSpokenChars = options.maxSpokenChars ?? 600
    this.maxSentences = options.maxSentences ?? 3
    this.llmConfig = options.llmSummarizer
    this.env = options.env ?? process.env
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  buildPrompt(
    userPrompt: string,
    locale: string,
    dialogStyle: 'live' | 'guided' = 'guided',
    securityMode?: SecurityMode,
  ): string {
    const base = formatterText(
      locale,
      dialogStyle === 'live' ? 'promptInstructionLive' : 'promptInstruction',
    )
    const instruction =
      securityMode === 'read-only'
        ? `${base} ${formatterText(locale, 'readOnlyGuidance')}`
        : base
    return `${instruction}\n\n${userPrompt}`
  }

  formatForSpeech(
    rawText: string,
    preFormattedSummary?: string,
    locale = 'es-ES',
  ): string {
    const source = preFormattedSummary?.trim() || rawText

    let text = source
    const hadCodeBlock = /```[\s\S]*?```/.test(text)
    text = text.replace(/```[\s\S]*?```/g, ' ')
    if (hadCodeBlock && text.trim() === '') {
      return formatterText(locale, 'codeBlockOnly')
    }

    text = text
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/`([^`]*)`/g, '$1')
      .replace(/^\s{0,3}#{1,6}\s+/gm, '')
      .replace(/(\*\*|__)(.*?)\1/g, '$2')
      .replace(/\*([^*\n]+)\*/g, '$1')
      .replace(/^\s*[-*+]\s+/gm, '')
      .replace(/^\s*\d+[.)]\s+/gm, '')
      .replace(/^\s*([-*_])\1{2,}\s*$/gm, ' ')

    const linkLabel = formatterText(locale, 'linkLabel')
    text = text.replace(/https?:\/\/[^\s<>"'\])]+/g, () => linkLabel)

    text = text.replace(/[A-Za-z]:\\(?:[^\\\s]+\\){1,}[^\\\s]+/g, (value) =>
      basename(value),
    )
    text = text.replace(/(?:\/[\w.@+-]+){3,}\/?/g, (value) => basename(value))
    text = text.replace(/\b(?:[\w.@+-]+\/){2,}[\w.@+-]+\b/g, (value) =>
      basename(value),
    )

    text = text.replace(/[\^~|\\<>`\u00B2\u00B3\u00B9\u2070-\u209F]/gu, ' ')

    text = text.replace(/\s+/g, ' ').trim()
    if (text === '') {
      return message(locale, 'emptyAgentResponse')
    }
    text = normalizeTechnicalTokensForSpeech(text, locale)

    const sentenceMatches = text.split(/(?<=[.!?])\s+/u)
    const sentences = sentenceMatches
      .map((sentence) => sentence.trim())
      .filter((sentence) => sentence !== '')
      .slice(0, this.maxSentences)
    let spoken = sentences.join(' ').trim()
    if (spoken === '') {
      spoken = text
    }

    if (spoken.length > this.maxSpokenChars) {
      const hardLimit = Math.max(0, this.maxSpokenChars - 3)
      let cut = spoken.slice(0, hardLimit)
      const lastSpace = cut.lastIndexOf(' ')
      if (lastSpace > hardLimit * 0.6) {
        cut = cut.slice(0, lastSpace)
      }
      spoken = `${cut.replace(/[\s,;:.!?-]+$/u, '')}...`
    }

    return spoken
  }

  /**
   * Level-1 formatting with a strict, deterministic Level-0 fallback. This
   * method never throws: any timeout, HTTP error, malformed payload or empty
   * completion returns the synchronous formatter output.
   */
  async formatForSpeechAsync(
    rawText: string,
    preFormattedSummary?: string,
    locale = 'es-ES',
  ): Promise<string> {
    const level0 = this.formatForSpeech(rawText, preFormattedSummary, locale)
    const config = this.llmConfig
    if (config === undefined || !config.enabled) {
      return level0
    }
    if (
      preFormattedSummary !== undefined &&
      preFormattedSummary.trim() !== ''
    ) {
      return level0
    }
    const minChars = config.minCharsForLlm ?? 240
    if (rawText.trim().length < minChars && !/```/.test(rawText)) {
      return level0
    }

    const apiKey =
      config.apiKey ?? this.env[config.apiKeyEnv ?? 'OPENAI_API_KEY']
    const timeoutMs = config.timeoutMs ?? 1500
    const controller = new AbortController()
    let timeoutTimer: NodeJS.Timeout | undefined

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      }
      if (apiKey !== undefined && apiKey !== '') {
        headers['Authorization'] = `Bearer ${apiKey}`
      }

      const request = this.fetchImpl(
        `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`,
        {
          method: 'POST',
          headers,
          signal: controller.signal,
          body: JSON.stringify({
            model: config.model,
            temperature: 0.2,
            max_tokens: 180,
            messages: [
              {
                role: 'system',
                content: formatterText(locale, 'promptInstruction'),
              },
              { role: 'user', content: rawText.slice(0, 8000) },
            ],
          }),
        },
      )
      // Even if an injected fetch ignores AbortSignal, the timeout race below
      // guarantees the Alexa turn never waits longer than `timeoutMs`.
      request.catch(() => undefined)
      const timeout = new Promise<null>((resolve) => {
        timeoutTimer = setTimeout(() => {
          controller.abort()
          resolve(null)
        }, timeoutMs)
        timeoutTimer.unref?.()
      })

      const response = await Promise.race([request, timeout])
      if (response === null || !response.ok) {
        return level0
      }
      const payload = (await response.json().catch(() => null)) as {
        choices?: Array<{ message?: { content?: unknown } }>
      } | null
      const content = payload?.choices?.[0]?.message?.content
      if (typeof content !== 'string' || content.trim() === '') {
        return level0
      }
      return this.formatForSpeech(content, undefined, locale)
    } catch {
      return level0
    } finally {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer)
      }
    }
  }
}

export function voiceFormatterFromConfig(
  voice: VoiceConfig,
  options: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch } = {},
): VoiceFormatter {
  return new VoiceFormatter({
    maxSpokenChars: voice.maxSpokenChars,
    maxSentences: voice.maxSentences,
    llmSummarizer: voice.llmSummarizer,
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.fetchImpl !== undefined
      ? { fetchImpl: options.fetchImpl }
      : {}),
  })
}

function normalizeTechnicalTokensForSpeech(
  text: string,
  locale: string,
): string {
  if (!formatterValue(locale, 'normalizeVersionNumbers')) {
    return text
  }
  const versionPrefix = formatterText(locale, 'versionPrefix')
  const versionSeparator = formatterText(locale, 'versionSeparator')
  return text
    .replace(
      /(?<![\w./-])(v)?(\d+)\.(\d+)\.(\d+)(?![\w-]|\.\w)/g,
      (_match, prefix: string | undefined, major, minor, patch) =>
        `${prefix !== undefined ? `${versionPrefix} ` : ''}${String(major)} ${versionSeparator} ${String(minor)} ${versionSeparator} ${String(patch)}`,
    )
    .replace(
      /(?<![\w/-])([A-Za-z0-9]+(?:-[A-Za-z0-9]+){2,})(?![\w/])/g,
      (match) => match.replaceAll('-', ' '),
    )
    .replace(/(?<![\w/])([A-Za-z0-9]+(?:_[A-Za-z0-9]+)+)(?![\w/])/g, (match) =>
      match.replaceAll('_', ' '),
    )
}

function basename(value: string): string {
  const cleaned = value.replace(/[.,;:!?]+$/u, '')
  const parts = cleaned.split(/[\\/]+/).filter((part) => part !== '')
  return parts.length > 0 ? (parts[parts.length - 1] ?? cleaned) : cleaned
}
