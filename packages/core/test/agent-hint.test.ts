import { describe, expect, it } from 'vitest'
import { extractAgentHint, type MatchableEntity } from '../src/index.js'

const AGENTS: MatchableEntity[] = [
  { id: 'claude', displayName: 'Claude Code', aliases: ['claude'] },
  { id: 'codex', displayName: 'Codex', aliases: ['codex'] },
  { id: 'opencode', displayName: 'OpenCode', aliases: ['open code'] },
]

describe('extractAgentHint', () => {
  it('extracts a leading agent followed by a comma and a question', () => {
    expect(
      extractAgentHint('Claude, ¿cuáles son las PRs abiertas?', AGENTS),
    ).toEqual({
      agentHint: 'claude',
      prompt: '¿cuáles son las PRs abiertas?',
    })
  })

  it("tolerates a connector before the agent and 'que' after it", () => {
    expect(
      extractAgentHint('a Claude que me resuma los pendientes', AGENTS),
    ).toEqual({
      agentHint: 'claude',
      prompt: 'me resuma los pendientes',
    })
    expect(extractAgentHint('para Codex cómo van los tests', AGENTS)).toEqual({
      agentHint: 'codex',
      prompt: 'cómo van los tests',
    })
  })

  it('matches multi-word aliases and compact speech', () => {
    expect(extractAgentHint('open code how is it going', AGENTS)).toEqual({
      agentHint: 'opencode',
      prompt: 'how is it going',
    })
    expect(extractAgentHint('Claude Code, check the tests', AGENTS)).toEqual({
      agentHint: 'claude',
      prompt: 'check the tests',
    })
  })

  it('handles English noise words and quotes', () => {
    expect(extractAgentHint('the "Codex" what is the status', AGENTS)).toEqual({
      agentHint: 'codex',
      prompt: 'what is the status',
    })
    expect(extractAgentHint('to Claude for the tests', AGENTS)).toEqual({
      agentHint: 'claude',
      prompt: 'the tests',
    })
  })

  it("keeps an accented interrogative 'qué' as prompt content", () => {
    expect(extractAgentHint('Claude, qué hora es', AGENTS)).toEqual({
      agentHint: 'claude',
      prompt: 'qué hora es',
    })
  })

  it('returns the untouched transcript when no agent leads it', () => {
    for (const transcript of [
      'pregunta qué hora es',
      'about the weather',
      'que hora es',
      'the weather in Madrid',
      'esto no es un agente',
      'eso es todo',
      'what does Claude think',
    ]) {
      expect(extractAgentHint(transcript, AGENTS)).toEqual({
        prompt: transcript,
      })
    }
  })

  it('does not treat a fuzzy common word as an agent', () => {
    const agents: MatchableEntity[] = [
      { id: 'agent', displayName: 'Agent', aliases: ['agent'] },
    ]
    expect(extractAgentHint('about the deployment', agents)).toEqual({
      prompt: 'about the deployment',
    })
  })

  it('returns the full transcript for unknown agents instead of chopping it', () => {
    expect(extractAgentHint('Spotify, play music', AGENTS)).toEqual({
      prompt: 'Spotify, play music',
    })
  })

  it('never throws on empty input or empty agent lists', () => {
    expect(extractAgentHint('', AGENTS)).toEqual({ prompt: '' })
    expect(extractAgentHint('Claude, check the tests', [])).toEqual({
      prompt: 'Claude, check the tests',
    })
  })
})
