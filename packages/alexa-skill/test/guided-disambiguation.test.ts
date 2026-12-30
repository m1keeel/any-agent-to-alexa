import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import {
  dialogMessage,
  dialogStrings,
  message,
  type AskBridgeResult,
  type BridgeGateway,
  type ConfirmPinResult,
  type JobCancelResult,
  type JobStatusResult,
  type RescuedCommand,
  type SwitchContextInput,
  type SwitchContextResult,
  type SwitchOptionsSnapshot,
} from '@any-agent-alexa/core'
import { createBridgeSkill } from '../src/index.js'

type Envelope = Record<string, unknown>

function loadFixture(locale: string, key: string): Envelope {
  const url = new URL(
    `../../../tests/fixtures/alexa/${locale}.json`,
    import.meta.url,
  )
  const all = JSON.parse(readFileSync(url, 'utf8')) as Record<string, Envelope>
  return structuredClone(all[key]!)
}

interface ResolutionAuthorityInput {
  authority?: string
  statusCode?: string
  values: Array<{ id?: string; name?: string }>
}

interface SlotInput {
  name: string
  value: string
  resolutionId?: string
  resolutionName?: string
  authorities?: ResolutionAuthorityInput[]
}

function slot(input: SlotInput): Record<string, unknown> {
  const authorities =
    input.authorities ??
    (input.resolutionId !== undefined || input.resolutionName !== undefined
      ? [
          {
            authority: 'amzn1.er-authority.echo-sdk.test',
            values: [
              {
                ...(input.resolutionId !== undefined
                  ? { id: input.resolutionId }
                  : {}),
                ...(input.resolutionName !== undefined
                  ? { name: input.resolutionName }
                  : {}),
              },
            ],
          },
        ]
      : [])
  return {
    name: input.name,
    value: input.value,
    confirmationStatus: 'NONE',
    ...(authorities.length > 0
      ? {
          resolutions: {
            resolutionsPerAuthority: authorities.map((authority) => ({
              ...(authority.authority !== undefined
                ? { authority: authority.authority }
                : {}),
              status: { code: authority.statusCode ?? 'ER_SUCCESS_MATCH' },
              values: authority.values.map((value) => ({
                value: {
                  ...(value.id !== undefined ? { id: value.id } : {}),
                  ...(value.name !== undefined ? { name: value.name } : {}),
                },
              })),
            })),
          },
        }
      : {}),
  }
}

function intentEnvelope(
  locale: string,
  intent: string,
  options: {
    attributes?: Record<string, unknown>
    slots?: Record<string, SlotInput>
  } = {},
): Envelope {
  const envelope = loadFixture(locale, 'askAgent')
  const session = envelope['session'] as Record<string, unknown>
  session['new'] = false
  session['attributes'] = options.attributes ?? {}
  const request = envelope['request'] as Record<string, unknown>
  request['requestId'] = `amzn1.echo-api.request.${intent}`
  request['locale'] = locale
  request['intent'] = {
    name: intent,
    confirmationStatus: 'NONE',
    ...(options.slots !== undefined
      ? {
          slots: Object.fromEntries(
            Object.entries(options.slots).map(([name, entry]) => [
              name,
              slot(entry),
            ]),
          ),
        }
      : {}),
  }
  return envelope
}

function bodyOf(response: Record<string, unknown>): Record<string, unknown> {
  return response['response'] as Record<string, unknown>
}

function speechOf(response: Record<string, unknown>): string {
  const outputSpeech = bodyOf(response)['outputSpeech'] as
    Record<string, unknown> | undefined
  const ssml =
    typeof outputSpeech?.['ssml'] === 'string' ? outputSpeech['ssml'] : ''
  return ssml.replace(/<[^>]+>/g, '')
}

function repromptOf(response: Record<string, unknown>): string {
  const reprompt = bodyOf(response)['reprompt'] as
    Record<string, unknown> | undefined
  const outputSpeech = reprompt?.['outputSpeech'] as
    Record<string, unknown> | undefined
  const ssml =
    typeof outputSpeech?.['ssml'] === 'string' ? outputSpeech['ssml'] : ''
  return ssml.replace(/<[^>]+>/g, '')
}

function attributesOf(
  response: Record<string, unknown>,
  previous: Record<string, unknown> = {},
): Record<string, unknown> {
  const attrs = response['sessionAttributes']
  return attrs !== null && typeof attrs === 'object'
    ? (attrs as Record<string, unknown>)
    : previous
}

interface DirectiveLike {
  type?: string
  updateBehavior?: string
  types?: Array<{
    name?: string
    values?: Array<{ id?: string; name?: { value?: string } }>
  }>
}

function directivesOf(response: Record<string, unknown>): DirectiveLike[] {
  const directives = bodyOf(response)['directives']
  return Array.isArray(directives) ? (directives as DirectiveLike[]) : []
}

function defaultSnapshot(
  overrides: Partial<SwitchOptionsSnapshot> = {},
): SwitchOptionsSnapshot {
  return {
    activeAgentId: 'claude',
    activeWorkspaceId: 'backend',
    agents: [
      { id: 'claude', displayName: 'Claude Code', aliases: ['claude'] },
      { id: 'opencode', displayName: 'OpenCode', aliases: ['opencode'] },
      { id: 'antigravity', displayName: 'Antigravity', aliases: ['agy'] },
    ],
    workspaces: [
      { id: 'backend', displayName: 'Backend API', aliases: ['backend'] },
      { id: 'lab', displayName: 'Voice Lab', aliases: ['lab'] },
    ],
    ...overrides,
  }
}

interface GatewayOptions {
  listSwitchOptions?: (userId: string) => Promise<SwitchOptionsSnapshot>
  classifyAskCommand?: (input: {
    userId: string
    locale: string
    query: string
  }) => Promise<RescuedCommand | null>
  ask?: () => Promise<AskBridgeResult>
  switchContext?: (input: SwitchContextInput) => Promise<SwitchContextResult>
  getStatus?: (
    userId: string,
    locale: string,
    jobId?: string,
  ) => Promise<JobStatusResult>
  waitForStatus?: () => Promise<JobStatusResult>
  cancel?: () => Promise<JobCancelResult>
  getActiveContext?: () => Promise<Record<string, unknown>>
  confirmPin?: () => Promise<ConfirmPinResult>
}

function createGateway(options: GatewayOptions = {}) {
  const ask = vi.fn(
    options.ask ??
      (async (): Promise<AskBridgeResult> => ({
        outcome: 'completed',
        jobId: 'job-1',
        speechText: 'Agent answer.',
      })),
  )
  const confirmPin = vi.fn(
    options.confirmPin ??
      (async (): Promise<ConfirmPinResult> => ({
        outcome: 'completed',
        jobId: 'job-1',
        speechText: 'PIN accepted.',
      })),
  )
  const switchContext = vi.fn(
    options.switchContext ??
      (async (): Promise<SwitchContextResult> => ({
        ok: true,
        agentId: 'opencode',
        agentDisplayName: 'OpenCode',
        hasExistingSession: false,
        speechText: 'Switched to OpenCode.',
      })),
  )
  const getStatus = vi.fn(
    options.getStatus ??
      (async (): Promise<JobStatusResult> => ({
        found: false,
        speechText: message('en-US', 'noJob'),
      })),
  )
  const waitForStatus = vi.fn(
    options.waitForStatus ??
      (async (): Promise<JobStatusResult> => ({
        found: true,
        jobId: 'job-1',
        status: 'completed',
        speechText: 'Final result.',
      })),
  )
  const cancel = vi.fn(
    options.cancel ??
      (async (): Promise<JobCancelResult> => ({
        cancelled: true,
        jobId: 'job-1',
        speechText: 'Okay, cancelled.',
      })),
  )
  const newConversation = vi.fn(async () => ({
    sessionsCleared: 1,
    lastJobCleared: true,
  }))
  const clearAgentSession = vi.fn(async () => ({ cleared: true }))
  const getActiveContext = vi.fn(
    options.getActiveContext ??
      (async () => ({ agentId: 'claude', agentDisplayName: 'Claude Code' })),
  )
  const listSwitchOptions =
    options.listSwitchOptions !== undefined
      ? vi.fn(options.listSwitchOptions)
      : undefined
  const classifyAskCommand =
    options.classifyAskCommand !== undefined
      ? vi.fn(options.classifyAskCommand)
      : undefined
  const gateway: BridgeGateway = {
    ask,
    confirmPin,
    switchContext,
    getStatus,
    getResult: vi.fn(async () => ({
      found: false,
      speechText: 'none',
    })),
    waitForStatus,
    cancel,
    parseAgentPrompt: vi.fn((transcript: string) => ({ prompt: transcript })),
    startConversation: vi.fn(async () => ({
      sessionsCleared: 0,
      lastJobCleared: false,
    })),
    newConversation,
    getActiveContext,
    clearAgentSession,
    detachFromVoice: vi.fn(async () => undefined),
    ...(listSwitchOptions !== undefined ? { listSwitchOptions } : {}),
    ...(classifyAskCommand !== undefined ? { classifyAskCommand } : {}),
  }
  return {
    gateway,
    ask,
    confirmPin,
    switchContext,
    getStatus,
    waitForStatus,
    cancel,
    newConversation,
    clearAgentSession,
    getActiveContext,
    listSwitchOptions,
    classifyAskCommand,
  }
}

describe('LaunchRequest dynamic entities', () => {
  it('attaches Dialog.UpdateDynamicEntities when listSwitchOptions is available', async () => {
    const spies = createGateway({
      listSwitchOptions: async () => defaultSnapshot(),
    })
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: 'en-US' })
    const response = await skill.invoke(loadFixture('en-US', 'launch'))

    expect(spies.listSwitchOptions).toHaveBeenCalledWith(
      'amzn1.ask.account.test',
    )
    expect(bodyOf(response)['shouldEndSession']).toBe(false)
    const directives = directivesOf(response)
    expect(directives).toHaveLength(1)
    expect(directives[0]).toMatchObject({
      type: 'Dialog.UpdateDynamicEntities',
      updateBehavior: 'REPLACE',
      types: [
        {
          name: 'AATA_TARGET_ENTITY',
          values: [
            { id: 'agent:claude' },
            { id: 'agent:opencode' },
            { id: 'agent:antigravity' },
            { id: 'workspace:backend' },
            { id: 'workspace:lab' },
          ],
        },
      ],
    })
  })

  it('returns no directive when listSwitchOptions is unavailable or empty', async () => {
    const without = createGateway()
    const skill = createBridgeSkill(without.gateway, {
      defaultLocale: 'en-US',
    })
    const response = await skill.invoke(loadFixture('en-US', 'launch'))
    expect(directivesOf(response)).toEqual([])

    const empty = createGateway({
      listSwitchOptions: async () =>
        defaultSnapshot({ agents: [], workspaces: [] }),
    })
    const emptySkill = createBridgeSkill(empty.gateway, {
      defaultLocale: 'en-US',
    })
    const emptyResponse = await emptySkill.invoke(
      loadFixture('en-US', 'launch'),
    )
    expect(directivesOf(emptyResponse)).toEqual([])
  })
})

describe('StartSwitchIntent and guided selector', () => {
  it('lists numbered agents and attaches dynamic entities', async () => {
    const spies = createGateway({
      listSwitchOptions: async () => defaultSnapshot(),
    })
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: 'en-US' })
    const locale = 'en-US'
    const response = await skill.invoke(
      intentEnvelope(locale, 'StartSwitchIntent', {
        slots: {
          contextKind: {
            name: 'contextKind',
            value: 'agent',
            resolutionId: 'agent',
            resolutionName: 'agent',
          },
        },
      }),
    )
    const optionList = '1, Claude Code; 2, OpenCode; 3, Antigravity'
    expect(spies.listSwitchOptions).toHaveBeenCalledWith(
      'amzn1.ask.account.test',
    )
    expect(speechOf(response)).toBe(
      dialogMessage(locale, 'chooseAgentPrompt', { options: optionList }),
    )
    expect(repromptOf(response)).toBe(
      dialogMessage(locale, 'chooseReprompt', { options: optionList }),
    )
    expect(attributesOf(response)['pendingAction']).toEqual({
      type: 'select_target',
      kind: 'agent',
      options: [
        { kind: 'agent', id: 'claude', displayName: 'Claude Code' },
        { kind: 'agent', id: 'opencode', displayName: 'OpenCode' },
        { kind: 'agent', id: 'antigravity', displayName: 'Antigravity' },
      ],
    })
    expect(directivesOf(response)).toHaveLength(1)
    expect(spies.switchContext).not.toHaveBeenCalled()
  })

  it('lists numbered workspaces for the workspace context kind', async () => {
    const spies = createGateway({
      listSwitchOptions: async () =>
        defaultSnapshot({ activeWorkspaceId: null }),
    })
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: 'es-ES' })
    const locale = 'es-ES'
    const response = await skill.invoke(
      intentEnvelope(locale, 'StartSwitchIntent', {
        slots: {
          contextKind: {
            name: 'contextKind',
            value: 'proyecto',
            resolutionId: 'workspace',
            resolutionName: 'proyecto',
          },
        },
      }),
    )
    const optionList = '1, Backend API; 2, Voice Lab'
    expect(speechOf(response)).toBe(
      dialogMessage(locale, 'chooseWorkspacePrompt', { options: optionList }),
    )
    expect(attributesOf(response)['pendingAction']).toEqual({
      type: 'select_target',
      kind: 'workspace',
      options: [
        { kind: 'workspace', id: 'backend', displayName: 'Backend API' },
        { kind: 'workspace', id: 'lab', displayName: 'Voice Lab' },
      ],
    })
  })

  it('asks which context kind when the contextKind slot is unresolved', async () => {
    const spies = createGateway({
      listSwitchOptions: async () => defaultSnapshot(),
    })
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: 'en-US' })
    const response = await skill.invoke(
      intentEnvelope('en-US', 'StartSwitchIntent', {
        attributes: { pendingAction: { type: 'agent_followup' } },
        slots: {
          contextKind: { name: 'contextKind', value: 'agent' },
        },
      }),
    )
    expect(speechOf(response)).toBe(
      dialogMessage('en-US', 'chooseContextKindPrompt'),
    )
    expect(attributesOf(response)['pendingAction']).toBeUndefined()
    expect(spies.listSwitchOptions).not.toHaveBeenCalled()
  })

  it.each([
    ['fresh launch', {}],
    [
      'pending selection',
      {
        pendingAction: {
          type: 'select_target',
          kind: 'agent',
          options: [
            { kind: 'agent', id: 'claude', displayName: 'Claude Code' },
            { kind: 'agent', id: 'opencode', displayName: 'OpenCode' },
          ],
        },
      },
    ],
    [
      'pending confirmation',
      {
        pendingAction: { type: 'confirm_action', action: 'cancel_job' },
      },
    ],
  ])(
    'refuses StartSwitchIntent while needs_approval is active (%s)',
    async (_label, attributes) => {
      const spies = createGateway({
        listSwitchOptions: async () => defaultSnapshot(),
        getStatus: async () => ({
          found: true,
          jobId: 'job-1',
          status: 'needs_approval',
          agentDisplayName: 'Claude Code',
          speechText: 'ignored',
        }),
      })
      const skill = createBridgeSkill(spies.gateway, {
        defaultLocale: 'en-US',
      })
      const response = await skill.invoke(
        intentEnvelope('en-US', 'StartSwitchIntent', {
          attributes,
          slots: {
            contextKind: {
              name: 'contextKind',
              value: 'agent',
              resolutionId: 'agent',
            },
          },
        }),
      )
      expect(speechOf(response)).toBe(
        message('en-US', 'statusNeedsApproval', { agent: 'Claude Code' }),
      )
      expect(repromptOf(response)).toBe(
        dialogStrings('en-US').confirmPinReprompt,
      )
      expect(attributesOf(response)['pendingAction']).toBeUndefined()
      expect(directivesOf(response)).toEqual([])
      expect(spies.listSwitchOptions).not.toHaveBeenCalled()
      expect(spies.switchContext).not.toHaveBeenCalled()
      expect(spies.confirmPin).not.toHaveBeenCalled()
    },
  )

  it('handles empty, only-active and single-alternative edge cases', async () => {
    const locale = 'en-US'
    const strings = dialogStrings(locale)

    const noAgents = createGateway({
      listSwitchOptions: async () =>
        defaultSnapshot({ agents: [], workspaces: [] }),
    })
    const noAgentsSkill = createBridgeSkill(noAgents.gateway, {
      defaultLocale: locale,
    })
    const noAgentsResponse = await noAgentsSkill.invoke(
      intentEnvelope(locale, 'StartSwitchIntent', {
        slots: {
          contextKind: {
            name: 'contextKind',
            value: 'agent',
            resolutionId: 'agent',
          },
        },
      }),
    )
    expect(speechOf(noAgentsResponse)).toBe(strings.chooseNoAgents)
    expect(attributesOf(noAgentsResponse)['pendingAction']).toBeUndefined()
    expect(directivesOf(noAgentsResponse)).toEqual([])

    const onlyActive = createGateway({
      listSwitchOptions: async () =>
        defaultSnapshot({
          activeAgentId: 'claude',
          agents: [
            {
              id: 'claude',
              displayName: 'Claude Code',
              aliases: ['claude'],
            },
          ],
          workspaces: [],
        }),
    })
    const onlyActiveSkill = createBridgeSkill(onlyActive.gateway, {
      defaultLocale: locale,
    })
    const onlyActiveResponse = await onlyActiveSkill.invoke(
      intentEnvelope(locale, 'StartSwitchIntent', {
        slots: {
          contextKind: {
            name: 'contextKind',
            value: 'agent',
            resolutionId: 'agent',
          },
        },
      }),
    )
    expect(speechOf(onlyActiveResponse)).toBe(
      dialogMessage(locale, 'chooseAlreadyOnlyAgent', {
        target: 'Claude Code',
      }),
    )
    expect(attributesOf(onlyActiveResponse)['pendingAction']).toBeUndefined()

    const singleAlternative = createGateway({
      listSwitchOptions: async () =>
        defaultSnapshot({
          activeAgentId: 'claude',
          agents: [
            {
              id: 'claude',
              displayName: 'Claude Code',
              aliases: ['claude'],
            },
            { id: 'opencode', displayName: 'OpenCode', aliases: ['opencode'] },
          ],
          workspaces: [
            { id: 'backend', displayName: 'Backend API', aliases: [] },
            { id: 'lab', displayName: 'Voice Lab', aliases: [] },
          ],
        }),
    })
    const singleSkill = createBridgeSkill(singleAlternative.gateway, {
      defaultLocale: locale,
    })
    const singleAgent = await singleSkill.invoke(
      intentEnvelope(locale, 'StartSwitchIntent', {
        slots: {
          contextKind: {
            name: 'contextKind',
            value: 'agent',
            resolutionId: 'agent',
          },
        },
      }),
    )
    expect(speechOf(singleAgent)).toBe(
      dialogMessage(locale, 'chooseSingleAgentConfirm', {
        target: 'OpenCode',
      }),
    )
    expect(repromptOf(singleAgent)).toBe(
      dialogMessage(locale, 'confirmActionReprompt'),
    )
    expect(attributesOf(singleAgent)['pendingAction']).toEqual({
      type: 'confirm_action',
      action: 'switch_agent',
      agentId: 'opencode',
    })

    const singleWorkspace = await singleSkill.invoke(
      intentEnvelope(locale, 'StartSwitchIntent', {
        slots: {
          contextKind: {
            name: 'contextKind',
            value: 'project',
            resolutionId: 'workspace',
          },
        },
      }),
    )
    expect(speechOf(singleWorkspace)).toBe(
      dialogMessage(locale, 'chooseSingleWorkspaceConfirm', {
        target: 'Voice Lab',
      }),
    )
    expect(attributesOf(singleWorkspace)['pendingAction']).toEqual({
      type: 'confirm_action',
      action: 'switch_workspace',
      workspaceId: 'lab',
    })
  })

  it('accepts a published dynamic entity beyond the top five selections', async () => {
    const agents = [
      { id: 'claude', displayName: 'Claude Code', aliases: ['claude'] },
      ...Array.from({ length: 6 }, (_, index) => ({
        id: `agent-${String(index + 2)}`,
        displayName: `Agent ${String(index + 2)}`,
        aliases: [],
      })),
    ]
    const spies = createGateway({
      listSwitchOptions: async () =>
        defaultSnapshot({ activeAgentId: 'claude', agents }),
    })
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: 'en-US' })
    const startResponse = await skill.invoke(
      intentEnvelope('en-US', 'StartSwitchIntent', {
        slots: {
          contextKind: {
            name: 'contextKind',
            value: 'agent',
            resolutionId: 'agent',
          },
        },
      }),
    )
    const pendingAction = attributesOf(startResponse)['pendingAction'] as {
      type: string
      options: Array<{ id: string }>
    }
    expect(pendingAction.type).toBe('select_target')
    expect(pendingAction.options.map((option) => option.id)).toEqual([
      'agent-2',
      'agent-3',
      'agent-4',
      'agent-5',
      'agent-6',
    ])
    const selection = await skill.invoke(
      intentEnvelope('en-US', 'SelectOptionIntent', {
        attributes: { pendingAction },
        slots: {
          targetEntity: {
            name: 'targetEntity',
            value: 'Agent 7',
            resolutionId: 'agent:agent-7',
            resolutionName: 'Agent 7',
          },
        },
      }),
    )
    expect(spies.switchContext).toHaveBeenCalledWith({
      userId: 'amzn1.ask.account.test',
      locale: 'en-US',
      agentHint: 'agent-7',
    })
    expect(attributesOf(selection)['pendingAction']).toEqual({
      type: 'agent_followup',
    })
  })

  it('caps options at five and prioritizes non-active alternatives', async () => {
    const agents = [
      { id: 'claude', displayName: 'Claude Code', aliases: ['claude'] },
      ...Array.from({ length: 5 }, (_, index) => ({
        id: `agent-${String(index + 2)}`,
        displayName: `Agent ${String(index + 2)}`,
        aliases: [],
      })),
    ]
    const spies = createGateway({
      listSwitchOptions: async () =>
        defaultSnapshot({ activeAgentId: 'claude', agents }),
    })
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: 'en-US' })
    const response = await skill.invoke(
      intentEnvelope('en-US', 'StartSwitchIntent', {
        slots: {
          contextKind: {
            name: 'contextKind',
            value: 'agent',
            resolutionId: 'agent',
          },
        },
      }),
    )
    expect(speechOf(response)).toContain(
      '1, Agent 2; 2, Agent 3; 3, Agent 4; 4, Agent 5; 5, Agent 6',
    )
    expect(attributesOf(response)['pendingAction']).toEqual({
      type: 'select_target',
      kind: 'agent',
      options: [
        { kind: 'agent', id: 'agent-2', displayName: 'Agent 2' },
        { kind: 'agent', id: 'agent-3', displayName: 'Agent 3' },
        { kind: 'agent', id: 'agent-4', displayName: 'Agent 4' },
        { kind: 'agent', id: 'agent-5', displayName: 'Agent 5' },
        { kind: 'agent', id: 'agent-6', displayName: 'Agent 6' },
      ],
    })
  })
})

describe('SwitchContextIntent guided fallback', () => {
  it('presents not-found options instead of a dead-end error', async () => {
    const spies = createGateway({
      listSwitchOptions: async () => defaultSnapshot(),
      switchContext: async () => ({
        ok: false,
        errorCode: 'AGENT_NOT_FOUND',
        hintKind: 'agent',
        speechText: 'Agent not found.',
      }),
    })
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: 'en-US' })
    const locale = 'en-US'
    const response = await skill.invoke(
      intentEnvelope(locale, 'SwitchContextIntent', {
        slots: { target: { name: 'target', value: 'nonexistent' } },
      }),
    )
    expect(spies.switchContext).toHaveBeenCalledWith({
      userId: 'amzn1.ask.account.test',
      locale,
      targetHint: 'nonexistent',
    })
    const optionList = '1, Claude Code; 2, OpenCode; 3, Antigravity'
    expect(speechOf(response)).toBe(
      dialogMessage(locale, 'chooseAgentNotFoundPrompt', {
        options: optionList,
      }),
    )
    expect(attributesOf(response)['pendingAction']).toMatchObject({
      type: 'select_target',
      kind: 'agent',
    })
    expect(directivesOf(response)).toHaveLength(1)
  })

  it('keeps the original error when listSwitchOptions is unavailable', async () => {
    const spies = createGateway({
      switchContext: async () => ({
        ok: false,
        errorCode: 'AGENT_NOT_FOUND',
        speechText: 'Agent not found.',
      }),
    })
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: 'en-US' })
    const response = await skill.invoke(
      intentEnvelope('en-US', 'SwitchContextIntent', {
        slots: { target: { name: 'target', value: 'nonexistent' } },
      }),
    )
    expect(speechOf(response)).toBe('Agent not found.')
    expect(attributesOf(response)['pendingAction']).toBeUndefined()
  })
})

describe('SelectOptionIntent', () => {
  const locale = 'en-US'
  const strings = dialogStrings(locale)

  it('never resolves needs_approval and asks for ConfirmPinIntent', async () => {
    const spies = createGateway({
      getStatus: async () => ({
        found: true,
        jobId: 'job-1',
        status: 'needs_approval',
        agentDisplayName: 'Claude Code',
        speechText: 'ignored',
      }),
    })
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
    const response = await skill.invoke(
      intentEnvelope(locale, 'SelectOptionIntent', {
        attributes: {
          pendingAction: {
            type: 'select_target',
            kind: 'agent',
            options: [
              { kind: 'agent', id: 'opencode', displayName: 'OpenCode' },
            ],
          },
        },
        slots: { optionNumber: { name: 'optionNumber', value: '1' } },
      }),
    )
    expect(spies.switchContext).not.toHaveBeenCalled()
    expect(speechOf(response)).toBe(
      message(locale, 'statusNeedsApproval', { agent: 'Claude Code' }),
    )
    expect(repromptOf(response)).toBe(strings.confirmPinReprompt)
    expect(attributesOf(response)['pendingAction']).toBeUndefined()
  })

  it('switches by option number and transitions session state', async () => {
    const spies = createGateway({
      switchContext: async () => ({
        ok: true,
        agentId: 'opencode',
        agentDisplayName: 'OpenCode',
        workspaceId: 'lab',
        hasExistingSession: true,
        speechText: 'Switched to OpenCode. New session?',
      }),
    })
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
    const response = await skill.invoke(
      intentEnvelope(locale, 'SelectOptionIntent', {
        attributes: {
          pendingAction: {
            type: 'select_target',
            kind: 'workspace',
            options: [
              { kind: 'workspace', id: 'backend', displayName: 'Backend API' },
              { kind: 'workspace', id: 'lab', displayName: 'Voice Lab' },
            ],
          },
        },
        slots: { optionNumber: { name: 'optionNumber', value: '2' } },
      }),
    )
    expect(spies.switchContext).toHaveBeenCalledWith({
      userId: 'amzn1.ask.account.test',
      locale,
      workspaceHint: 'lab',
    })
    expect(speechOf(response)).toBe('Switched to OpenCode. New session?')
    expect(repromptOf(response)).toBe(strings.confirmNewSessionReprompt)
    expect(attributesOf(response)['pendingAction']).toEqual({
      type: 'confirm_new_session',
      agentId: 'opencode',
      agentDisplayName: 'OpenCode',
      workspaceId: 'lab',
    })
  })

  it('selects an agent by dynamic entity resolution or display name', async () => {
    const spies = createGateway({
      switchContext: async () => ({
        ok: true,
        agentId: 'antigravity',
        agentDisplayName: 'Antigravity',
        hasExistingSession: false,
        speechText: 'Switched to Antigravity.',
      }),
    })
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
    const pendingAction = {
      type: 'select_target',
      kind: 'agent',
      options: [
        { kind: 'agent', id: 'claude', displayName: 'Claude Code' },
        { kind: 'agent', id: 'antigravity', displayName: 'Antigravity' },
      ],
    }
    const byResolution = await skill.invoke(
      intentEnvelope(locale, 'SelectOptionIntent', {
        attributes: { pendingAction },
        slots: {
          targetEntity: {
            name: 'targetEntity',
            value: 'Antigravity',
            resolutionId: 'agent:antigravity',
            resolutionName: 'Antigravity',
          },
        },
      }),
    )
    expect(spies.switchContext).toHaveBeenLastCalledWith({
      userId: 'amzn1.ask.account.test',
      locale,
      agentHint: 'antigravity',
    })
    expect(attributesOf(byResolution)['pendingAction']).toEqual({
      type: 'agent_followup',
    })

    const byName = await skill.invoke(
      intentEnvelope(locale, 'SelectOptionIntent', {
        attributes: { pendingAction },
        slots: {
          targetEntity: { name: 'targetEntity', value: 'Claude Code' },
        },
      }),
    )
    expect(spies.switchContext).toHaveBeenLastCalledWith({
      userId: 'amzn1.ask.account.test',
      locale,
      agentHint: 'claude',
    })
    expect(attributesOf(byName)['pendingAction']).toEqual({
      type: 'agent_followup',
    })
  })

  it('keeps select_target and asks again for an invalid option', async () => {
    const spies = createGateway()
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
    const pendingAction = {
      type: 'select_target',
      kind: 'agent',
      options: [
        { kind: 'agent', id: 'claude', displayName: 'Claude Code' },
        { kind: 'agent', id: 'opencode', displayName: 'OpenCode' },
      ],
    }
    const optionList = '1, Claude Code; 2, OpenCode'
    const response = await skill.invoke(
      intentEnvelope(locale, 'SelectOptionIntent', {
        attributes: { pendingAction },
        slots: { optionNumber: { name: 'optionNumber', value: '9' } },
      }),
    )
    expect(spies.switchContext).not.toHaveBeenCalled()
    expect(speechOf(response)).toBe(
      dialogMessage(locale, 'chooseInvalidOption', { options: optionList }),
    )
    expect(repromptOf(response)).toBe(
      dialogMessage(locale, 'chooseReprompt', { options: optionList }),
    )
    expect(attributesOf(response)['pendingAction']).toEqual(pendingAction)
  })

  it('requires yes/no confirmation for a dynamic entity outside selection mode', async () => {
    const spies = createGateway()
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
    const response = await skill.invoke(
      intentEnvelope(locale, 'SelectOptionIntent', {
        slots: {
          targetEntity: {
            name: 'targetEntity',
            value: 'OpenCode',
            resolutionId: 'agent:opencode',
            resolutionName: 'OpenCode',
          },
        },
      }),
    )
    expect(spies.switchContext).not.toHaveBeenCalled()
    expect(speechOf(response)).toBe(
      dialogMessage(locale, 'confirmActionSwitchAgent', {
        target: 'OpenCode',
      }),
    )
    expect(repromptOf(response)).toBe(
      dialogMessage(locale, 'confirmActionReprompt'),
    )
    const attrs = attributesOf(response)
    expect(attrs['pendingAction']).toEqual({
      type: 'confirm_action',
      action: 'switch_agent',
      agentId: 'opencode',
    })

    const workspaceResponse = await skill.invoke(
      intentEnvelope(locale, 'SelectOptionIntent', {
        slots: {
          targetEntity: {
            name: 'targetEntity',
            value: 'Voice Lab',
            resolutionId: 'workspace:lab',
            resolutionName: 'Voice Lab',
          },
        },
      }),
    )
    expect(speechOf(workspaceResponse)).toBe(
      dialogMessage(locale, 'confirmActionSwitchWorkspace', {
        target: 'Voice Lab',
      }),
    )
    expect(attributesOf(workspaceResponse)['pendingAction']).toEqual({
      type: 'confirm_action',
      action: 'switch_workspace',
      workspaceId: 'lab',
    })

    const yesResponse = await skill.invoke(
      intentEnvelope(locale, 'AMAZON.YesIntent', { attributes: attrs }),
    )
    expect(spies.switchContext).toHaveBeenCalledWith({
      userId: 'amzn1.ask.account.test',
      locale,
      agentHint: 'opencode',
    })
    expect(attributesOf(yesResponse)['pendingAction']).toEqual({
      type: 'agent_followup',
    })
  })

  it.each(['static-first', 'dynamic-first'] as const)(
    'prefers the dynamic resolution for an agent alias outside selection mode (%s)',
    async (order) => {
      const staticAuthority = {
        authority: 'amzn1.er-authority.echo-sdk.test.AATA_TARGET_ENTITY',
        values: [{ name: 'claude' }],
      }
      const dynamicAuthority = {
        authority: 'amzn1.er-authority.echo-sdk.dynamic.AATA_TARGET_ENTITY',
        values: [{ id: 'agent:my-claude', name: 'Anthropic Assistant' }],
      }
      const authorities =
        order === 'static-first'
          ? [staticAuthority, dynamicAuthority]
          : [dynamicAuthority, staticAuthority]
      const spies = createGateway()
      const skill = createBridgeSkill(spies.gateway, {
        defaultLocale: locale,
      })
      const response = await skill.invoke(
        intentEnvelope(locale, 'SelectOptionIntent', {
          slots: {
            targetEntity: {
              name: 'targetEntity',
              value: 'claude',
              authorities,
            },
          },
        }),
      )
      expect(speechOf(response)).toBe(
        dialogMessage(locale, 'confirmActionSwitchAgent', {
          target: 'Anthropic Assistant',
        }),
      )
      expect(attributesOf(response)['pendingAction']).toEqual({
        type: 'confirm_action',
        action: 'switch_agent',
        agentId: 'my-claude',
      })
      expect(spies.switchContext).not.toHaveBeenCalled()
    },
  )

  it.each(['static-first', 'dynamic-first'] as const)(
    'selects an agent alias inside select_target via the dynamic resolution (%s)',
    async (order) => {
      const staticAuthority = {
        authority: 'amzn1.er-authority.echo-sdk.test.AATA_TARGET_ENTITY',
        values: [{ name: 'claude' }],
      }
      const dynamicAuthority = {
        authority: 'amzn1.er-authority.echo-sdk.dynamic.AATA_TARGET_ENTITY',
        values: [{ id: 'agent:my-claude', name: 'Anthropic Assistant' }],
      }
      const authorities =
        order === 'static-first'
          ? [staticAuthority, dynamicAuthority]
          : [dynamicAuthority, staticAuthority]
      const spies = createGateway()
      const skill = createBridgeSkill(spies.gateway, {
        defaultLocale: locale,
      })
      const response = await skill.invoke(
        intentEnvelope(locale, 'SelectOptionIntent', {
          attributes: {
            pendingAction: {
              type: 'select_target',
              kind: 'agent',
              options: [
                {
                  kind: 'agent',
                  id: 'my-claude',
                  displayName: 'Anthropic Assistant',
                },
                { kind: 'agent', id: 'opencode', displayName: 'OpenCode' },
              ],
            },
          },
          slots: {
            targetEntity: {
              name: 'targetEntity',
              value: 'claude',
              authorities,
            },
          },
        }),
      )
      expect(spies.switchContext).toHaveBeenCalledWith({
        userId: 'amzn1.ask.account.test',
        locale,
        agentHint: 'my-claude',
      })
      expect(attributesOf(response)['pendingAction']).toEqual({
        type: 'agent_followup',
      })
    },
  )

  it('falls back with contextual guidance outside selection mode', async () => {
    const spies = createGateway()
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
    const response = await skill.invoke(
      intentEnvelope(locale, 'SelectOptionIntent', {
        slots: { optionNumber: { name: 'optionNumber', value: '1' } },
      }),
    )
    expect(spies.switchContext).not.toHaveBeenCalled()
    expect(speechOf(response)).toBe(
      dialogMessage(locale, 'fallbackContextHint'),
    )
    expect(repromptOf(response)).toBe(
      dialogMessage(locale, 'fallbackReprompt', { agent: 'Claude Code' }),
    )
  })
})

describe('AskAgentIntent command rescue', () => {
  const locale = 'en-US'
  const strings = dialogStrings(locale)

  it('executes rescued status and result commands without calling ask', async () => {
    const spies = createGateway({
      classifyAskCommand: async () => ({ kind: 'status' }),
      waitForStatus: async () => ({
        found: true,
        jobId: 'job-1',
        status: 'running',
        speechText: 'Still working. Should I keep waiting?',
      }),
    })
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
    const response = await skill.invoke(
      intentEnvelope(locale, 'AskAgentIntent', {
        slots: { query: { name: 'query', value: 'what is the status' } },
      }),
    )
    expect(spies.classifyAskCommand).toHaveBeenCalledWith({
      userId: 'amzn1.ask.account.test',
      locale,
      query: 'what is the status',
    })
    expect(spies.waitForStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'amzn1.ask.account.test',
        locale,
      }),
    )
    expect(spies.ask).not.toHaveBeenCalled()
    expect(speechOf(response)).toBe('Still working. Should I keep waiting?')
    expect(attributesOf(response)['pendingAction']).toEqual({
      type: 'waiting_for_job',
      jobId: 'job-1',
    })

    spies.classifyAskCommand!.mockResolvedValueOnce({ kind: 'result' })
    spies.waitForStatus.mockResolvedValueOnce({
      found: true,
      jobId: 'job-1',
      status: 'completed',
      speechText: 'The result.',
    })
    const resultResponse = await skill.invoke(
      intentEnvelope(locale, 'AskAgentIntent', {
        slots: { query: { name: 'query', value: 'the result' } },
      }),
    )
    expect(spies.ask).not.toHaveBeenCalled()
    expect(speechOf(resultResponse)).toBe('The result.')
    expect(attributesOf(resultResponse)['pendingAction']).toEqual({
      type: 'agent_followup',
    })
  })

  it('confirms rescued cancel and new conversation commands before acting', async () => {
    const spies = createGateway({
      classifyAskCommand: async () => ({ kind: 'cancel_job' }),
    })
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
    const cancelResponse = await skill.invoke(
      intentEnvelope(locale, 'AskAgentIntent', {
        slots: { query: { name: 'query', value: 'cancel the task' } },
      }),
    )
    expect(spies.cancel).not.toHaveBeenCalled()
    expect(speechOf(cancelResponse)).toBe(
      dialogMessage(locale, 'confirmActionCancelJob'),
    )
    expect(repromptOf(cancelResponse)).toBe(
      dialogMessage(locale, 'confirmActionReprompt'),
    )
    const cancelAttrs = attributesOf(cancelResponse)
    expect(cancelAttrs['pendingAction']).toEqual({
      type: 'confirm_action',
      action: 'cancel_job',
    })
    const yesCancel = await skill.invoke(
      intentEnvelope(locale, 'AMAZON.YesIntent', { attributes: cancelAttrs }),
    )
    expect(spies.cancel).toHaveBeenCalledWith('amzn1.ask.account.test', locale)
    expect(speechOf(yesCancel)).toBe('Okay, cancelled.')
    expect(attributesOf(yesCancel)['pendingAction']).toBeUndefined()

    const declinedSpies = createGateway({
      classifyAskCommand: async () => ({ kind: 'new_conversation' }),
    })
    const declinedSkill = createBridgeSkill(declinedSpies.gateway, {
      defaultLocale: locale,
    })
    const conversationResponse = await declinedSkill.invoke(
      intentEnvelope(locale, 'AskAgentIntent', {
        slots: {
          query: { name: 'query', value: 'new conversation' },
        },
      }),
    )
    expect(speechOf(conversationResponse)).toBe(
      dialogMessage(locale, 'confirmActionNewConversation'),
    )
    const conversationAttrs = attributesOf(conversationResponse)
    const yesConversation = await declinedSkill.invoke(
      intentEnvelope(locale, 'AMAZON.YesIntent', {
        attributes: conversationAttrs,
      }),
    )
    expect(declinedSpies.newConversation).toHaveBeenCalledWith(
      'amzn1.ask.account.test',
    )
    expect(speechOf(yesConversation)).toBe(strings.newConversation)
    expect(attributesOf(yesConversation)['pendingAction']).toBeUndefined()

    const noSpies = createGateway({
      classifyAskCommand: async () => ({ kind: 'cancel_job' }),
    })
    const noSkill = createBridgeSkill(noSpies.gateway, {
      defaultLocale: locale,
    })
    const noResponse = await noSkill.invoke(
      intentEnvelope(locale, 'AskAgentIntent', {
        slots: { query: { name: 'query', value: 'cancel the task' } },
      }),
    )
    const declined = await noSkill.invoke(
      intentEnvelope(locale, 'AMAZON.NoIntent', {
        attributes: attributesOf(noResponse),
      }),
    )
    expect(noSpies.cancel).not.toHaveBeenCalled()
    expect(speechOf(declined)).toBe(
      dialogMessage(locale, 'confirmActionDeclined'),
    )
    expect(repromptOf(declined)).toBe(strings.liveReprompt)
    expect(attributesOf(declined)['pendingAction']).toBeUndefined()
  })

  it('presents options for rescued start_switch and unresolved switch_target', async () => {
    const spies = createGateway({
      listSwitchOptions: async () => defaultSnapshot(),
      classifyAskCommand: async () => ({
        kind: 'start_switch',
        targetKind: 'any',
      }),
    })
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
    const anyResponse = await skill.invoke(
      intentEnvelope(locale, 'AskAgentIntent', {
        slots: { query: { name: 'query', value: 'switch' } },
      }),
    )
    expect(speechOf(anyResponse)).toBe(
      dialogMessage(locale, 'chooseContextKindPrompt'),
    )
    expect(attributesOf(anyResponse)['pendingAction']).toBeUndefined()

    spies.classifyAskCommand!.mockResolvedValueOnce({
      kind: 'switch_target',
      targetKind: 'workspace',
      targetHint: 'missing',
    })
    const notFoundResponse = await skill.invoke(
      intentEnvelope(locale, 'AskAgentIntent', {
        slots: { query: { name: 'query', value: 'switch missing' } },
      }),
    )
    expect(speechOf(notFoundResponse)).toContain(
      dialogMessage(locale, 'chooseWorkspaceNotFoundPrompt', {
        options: '1, Backend API; 2, Voice Lab',
      }),
    )
    expect(attributesOf(notFoundResponse)['pendingAction']).toEqual({
      type: 'select_target',
      kind: 'workspace',
      options: [
        { kind: 'workspace', id: 'backend', displayName: 'Backend API' },
        { kind: 'workspace', id: 'lab', displayName: 'Voice Lab' },
      ],
    })
  })

  it('confirms rescued resolved targets and completes both switches on yes', async () => {
    const spies = createGateway({
      classifyAskCommand: async () => ({
        kind: 'switch_target',
        targetKind: 'any',
        targetHint: 'antigravity in lab',
        resolved: {
          agentId: 'antigravity',
          agentDisplayName: 'Antigravity',
          workspaceId: 'lab',
          workspaceDisplayName: 'Voice Lab',
        },
      }),
      switchContext: async () => ({
        ok: true,
        agentId: 'antigravity',
        agentDisplayName: 'Antigravity',
        workspaceId: 'lab',
        workspaceDisplayName: 'Voice Lab',
        hasExistingSession: true,
        speechText: 'Switched to Antigravity in Voice Lab.',
      }),
    })
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
    const response = await skill.invoke(
      intentEnvelope(locale, 'AskAgentIntent', {
        slots: {
          query: { name: 'query', value: 'switch to antigravity in lab' },
        },
      }),
    )
    expect(speechOf(response)).toBe(
      dialogMessage(locale, 'confirmActionSwitchBoth', {
        agent: 'Antigravity',
        workspace: 'Voice Lab',
      }),
    )
    expect(repromptOf(response)).toBe(
      dialogMessage(locale, 'confirmActionReprompt'),
    )
    const attrs = attributesOf(response)
    expect(attrs['pendingAction']).toEqual({
      type: 'confirm_action',
      action: 'switch_both',
      agentId: 'antigravity',
      workspaceId: 'lab',
    })
    const yesResponse = await skill.invoke(
      intentEnvelope(locale, 'AMAZON.YesIntent', { attributes: attrs }),
    )
    expect(spies.switchContext).toHaveBeenCalledWith({
      userId: 'amzn1.ask.account.test',
      locale,
      agentHint: 'antigravity',
      workspaceHint: 'lab',
    })
    expect(speechOf(yesResponse)).toBe('Switched to Antigravity in Voice Lab.')
    expect(repromptOf(yesResponse)).toBe(strings.confirmNewSessionReprompt)
    expect(attributesOf(yesResponse)['pendingAction']).toEqual({
      type: 'confirm_new_session',
      agentId: 'antigravity',
      agentDisplayName: 'Antigravity',
      workspaceId: 'lab',
    })
  })

  it('proceeds with normal ask when no command is rescued', async () => {
    const spies = createGateway({
      classifyAskCommand: async () => null,
      ask: async () => ({
        outcome: 'completed',
        jobId: 'job-1',
        speechText: 'Agent answer.',
      }),
    })
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
    const response = await skill.invoke(
      intentEnvelope(locale, 'AskAgentIntent', {
        slots: {
          query: { name: 'query', value: 'check the tests' },
        },
      }),
    )
    expect(spies.classifyAskCommand).toHaveBeenCalledWith({
      userId: 'amzn1.ask.account.test',
      locale,
      query: 'check the tests',
    })
    expect(spies.ask).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'check the tests' }),
    )
    expect(speechOf(response)).toBe('Agent answer.')
  })
})

describe('Yes/No and FallbackIntent state handling', () => {
  const locale = 'en-US'
  const strings = dialogStrings(locale)

  it('keeps select_target on Yes and clears it on No', async () => {
    const spies = createGateway()
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
    const pendingAction = {
      type: 'select_target',
      kind: 'agent',
      options: [{ kind: 'agent', id: 'opencode', displayName: 'OpenCode' }],
    }
    const optionList = '1, OpenCode'
    const yes = await skill.invoke(
      intentEnvelope(locale, 'AMAZON.YesIntent', {
        attributes: { pendingAction },
      }),
    )
    expect(speechOf(yes)).toBe(
      dialogMessage(locale, 'chooseReprompt', { options: optionList }),
    )
    expect(attributesOf(yes)['pendingAction']).toEqual(pendingAction)

    const no = await skill.invoke(
      intentEnvelope(locale, 'AMAZON.NoIntent', {
        attributes: { pendingAction },
      }),
    )
    expect(speechOf(no)).toBe(dialogMessage(locale, 'confirmActionDeclined'))
    expect(repromptOf(no)).toBe(strings.liveReprompt)
    expect(attributesOf(no)['pendingAction']).toBeUndefined()
  })

  it('refuses to resolve needs_approval through rescued confirm actions', async () => {
    const spies = createGateway({
      getStatus: async () => ({
        found: true,
        jobId: 'job-1',
        status: 'needs_approval',
        agentDisplayName: 'Claude Code',
        speechText: message(locale, 'statusNeedsApproval', {
          agent: 'Claude Code',
        }),
      }),
    })
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
    const response = await skill.invoke(
      intentEnvelope(locale, 'AMAZON.YesIntent', {
        attributes: {
          pendingAction: {
            type: 'confirm_action',
            action: 'cancel_job',
          },
        },
      }),
    )
    expect(spies.cancel).not.toHaveBeenCalled()
    expect(spies.confirmPin).not.toHaveBeenCalled()
    expect(speechOf(response)).toBe(
      message(locale, 'statusNeedsApproval', { agent: 'Claude Code' }),
    )
    expect(repromptOf(response)).toBe(strings.confirmPinReprompt)
    expect(attributesOf(response)['pendingAction']).toBeUndefined()
  })

  it('preserves select_target and confirm states on FallbackIntent', async () => {
    const spies = createGateway({
      listSwitchOptions: async () => defaultSnapshot(),
    })
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
    const pendingSelect = {
      type: 'select_target',
      kind: 'agent',
      options: [
        { kind: 'agent', id: 'claude', displayName: 'Claude Code' },
        { kind: 'agent', id: 'opencode', displayName: 'OpenCode' },
      ],
    }
    const optionList = '1, Claude Code; 2, OpenCode'
    const selectResponse = await skill.invoke(
      intentEnvelope(locale, 'AMAZON.FallbackIntent', {
        attributes: { pendingAction: pendingSelect },
      }),
    )
    expect(speechOf(selectResponse)).toBe(
      dialogMessage(locale, 'chooseReprompt', { options: optionList }),
    )
    expect(attributesOf(selectResponse)['pendingAction']).toEqual(pendingSelect)
    expect(directivesOf(selectResponse)).toHaveLength(1)
    expect(spies.getStatus).toHaveBeenCalledTimes(1)

    const confirmAction = {
      type: 'confirm_action',
      action: 'new_conversation',
    }
    const confirmResponse = await skill.invoke(
      intentEnvelope(locale, 'AMAZON.FallbackIntent', {
        attributes: { pendingAction: confirmAction },
      }),
    )
    expect(speechOf(confirmResponse)).toBe(
      dialogMessage(locale, 'confirmActionReprompt'),
    )
    expect(attributesOf(confirmResponse)['pendingAction']).toEqual(
      confirmAction,
    )

    const confirmSession = {
      type: 'confirm_new_session',
      agentId: 'opencode',
      agentDisplayName: 'OpenCode',
      workspaceId: null,
    }
    const sessionResponse = await skill.invoke(
      intentEnvelope(locale, 'AMAZON.FallbackIntent', {
        attributes: { pendingAction: confirmSession },
      }),
    )
    expect(speechOf(sessionResponse)).toBe(
      dialogMessage(locale, 'confirmActionReprompt'),
    )
    expect(attributesOf(sessionResponse)['pendingAction']).toEqual(
      confirmSession,
    )
    expect(spies.getStatus).toHaveBeenCalledTimes(3)
  })

  it('prioritizes needs_approval over pending selection and confirmation prompts', async () => {
    const spies = createGateway({
      listSwitchOptions: async () => defaultSnapshot(),
      getStatus: async () => ({
        found: true,
        jobId: 'job-1',
        status: 'needs_approval',
        agentDisplayName: 'Claude Code',
        speechText: 'ignored',
      }),
    })
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
    const pendingSelect = {
      type: 'select_target',
      kind: 'agent',
      options: [
        { kind: 'agent', id: 'claude', displayName: 'Claude Code' },
        { kind: 'agent', id: 'opencode', displayName: 'OpenCode' },
      ],
    }
    const selectResponse = await skill.invoke(
      intentEnvelope(locale, 'AMAZON.FallbackIntent', {
        attributes: { pendingAction: pendingSelect },
      }),
    )
    expect(speechOf(selectResponse)).toBe(
      message(locale, 'statusNeedsApproval', { agent: 'Claude Code' }),
    )
    expect(repromptOf(selectResponse)).toBe(strings.confirmPinReprompt)
    expect(attributesOf(selectResponse)['pendingAction']).toEqual(pendingSelect)
    expect(directivesOf(selectResponse)).toEqual([])
    expect(spies.switchContext).not.toHaveBeenCalled()
    expect(spies.confirmPin).not.toHaveBeenCalled()

    const pendingConfirm = {
      type: 'confirm_action',
      action: 'cancel_job',
    }
    const confirmResponse = await skill.invoke(
      intentEnvelope(locale, 'AMAZON.FallbackIntent', {
        attributes: { pendingAction: pendingConfirm },
      }),
    )
    expect(speechOf(confirmResponse)).toBe(
      message(locale, 'statusNeedsApproval', { agent: 'Claude Code' }),
    )
    expect(repromptOf(confirmResponse)).toBe(strings.confirmPinReprompt)
    expect(attributesOf(confirmResponse)['pendingAction']).toEqual(
      pendingConfirm,
    )
    expect(spies.cancel).not.toHaveBeenCalled()
    expect(spies.confirmPin).not.toHaveBeenCalled()
  })

  it('gives state-aware guidance from gateway status', async () => {
    const spies = createGateway({
      getStatus: async () => ({
        found: true,
        jobId: 'job-1',
        status: 'needs_approval',
        agentDisplayName: 'Claude Code',
        speechText: 'ignored',
      }),
    })
    const skill = createBridgeSkill(spies.gateway, { defaultLocale: locale })
    const approval = await skill.invoke(
      intentEnvelope(locale, 'AMAZON.FallbackIntent'),
    )
    expect(speechOf(approval)).toBe(
      message(locale, 'statusNeedsApproval', { agent: 'Claude Code' }),
    )
    expect(repromptOf(approval)).toBe(strings.confirmPinReprompt)

    spies.getStatus.mockResolvedValueOnce({
      found: true,
      jobId: 'job-1',
      status: 'running',
      speechText: 'Working.',
    })
    const waiting = await skill.invoke(
      intentEnvelope(locale, 'AMAZON.FallbackIntent'),
    )
    expect(speechOf(waiting)).toBe(dialogMessage(locale, 'fallbackWaitingHint'))
    expect(repromptOf(waiting)).toBe(strings.waitingReprompt)

    spies.getStatus.mockResolvedValueOnce({
      found: false,
      speechText: message(locale, 'noJob'),
    })
    const idle = await skill.invoke(
      intentEnvelope(locale, 'AMAZON.FallbackIntent'),
    )
    expect(speechOf(idle)).toBe(dialogMessage(locale, 'fallbackContextHint'))
    expect(repromptOf(idle)).toBe(
      dialogMessage(locale, 'fallbackReprompt', { agent: 'Claude Code' }),
    )
  })
})
