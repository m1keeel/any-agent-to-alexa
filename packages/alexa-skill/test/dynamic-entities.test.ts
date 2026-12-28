import { describe, expect, it } from 'vitest'
import {
  MAX_DYNAMIC_ENTITY_VALUES,
  TARGET_ENTITY_SLOT_TYPE,
  buildDynamicTargetEntitiesDirective,
} from '../src/index.js'

describe('buildDynamicTargetEntitiesDirective', () => {
  it('encodes enabled agents and workspaces with unique non-empty synonyms', () => {
    const directive = buildDynamicTargetEntitiesDirective({
      activeAgentId: 'claude',
      activeWorkspaceId: 'lab',
      agents: [
        {
          id: 'claude',
          displayName: 'Claude Code',
          aliases: ['claude', 'Claude', '  ', ''],
        },
        { id: 'agy', displayName: 'Antigravity', aliases: [] },
        { id: 'empty', displayName: '   ', aliases: ['hidden'] },
      ],
      workspaces: [
        { id: 'lab', displayName: 'Voice Lab', aliases: ['lab', 'lab'] },
        { id: 'backend', displayName: 'Backend API', aliases: ['api'] },
      ],
    })

    expect(directive).toEqual({
      type: 'Dialog.UpdateDynamicEntities',
      updateBehavior: 'REPLACE',
      types: [
        {
          name: TARGET_ENTITY_SLOT_TYPE,
          values: [
            {
              id: 'agent:claude',
              name: { value: 'Claude Code', synonyms: ['claude'] },
            },
            {
              id: 'agent:agy',
              name: { value: 'Antigravity', synonyms: [] },
            },
            {
              id: 'workspace:lab',
              name: { value: 'Voice Lab', synonyms: ['lab'] },
            },
            {
              id: 'workspace:backend',
              name: { value: 'Backend API', synonyms: ['api'] },
            },
          ],
        },
      ],
    })
  })

  it('returns undefined when there are no values', () => {
    expect(
      buildDynamicTargetEntitiesDirective({
        activeWorkspaceId: null,
        agents: [],
        workspaces: [],
      }),
    ).toBeUndefined()
    expect(
      buildDynamicTargetEntitiesDirective({
        activeAgentId: 'claude',
        agents: [{ id: 'claude', displayName: '  ', aliases: ['claude'] }],
        workspaces: [],
      }),
    ).toBeUndefined()
  })

  it('caps values at the Alexa limit', () => {
    const agents = Array.from(
      { length: MAX_DYNAMIC_ENTITY_VALUES + 20 },
      (_, index) => ({
        id: `agent-${String(index)}`,
        displayName: `Agent ${String(index)}`,
        aliases: [],
      }),
    )
    const directive = buildDynamicTargetEntitiesDirective({
      activeWorkspaceId: null,
      agents,
      workspaces: [{ id: 'lab', displayName: 'Voice Lab', aliases: ['lab'] }],
    })
    const types =
      directive?.type === 'Dialog.UpdateDynamicEntities'
        ? directive.types
        : undefined
    expect(types?.[0]?.values).toHaveLength(MAX_DYNAMIC_ENTITY_VALUES)
    expect(types?.[0]?.values?.[0]?.id).toBe('agent:agent-0')
    expect(types?.[0]?.values?.at(-1)?.id).toBe('agent:agent-99')
  })
})
