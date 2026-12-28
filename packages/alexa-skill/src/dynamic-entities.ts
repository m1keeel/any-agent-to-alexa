import type { Directive } from 'ask-sdk-model'
import type { SwitchOptionsSnapshot } from '@any-agent-alexa/core'

export const TARGET_ENTITY_SLOT_TYPE = 'AATA_TARGET_ENTITY'
export const MAX_DYNAMIC_ENTITY_VALUES = 100

function uniqueNonEmptyAliases(aliases: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const alias of aliases) {
    const trimmed = alias.trim()
    if (trimmed === '') {
      continue
    }
    const key = trimmed.toLowerCase()
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    result.push(trimmed)
  }
  return result
}

export function buildDynamicTargetEntitiesDirective(
  snapshot: SwitchOptionsSnapshot,
): Directive | undefined {
  const values: Array<{
    id: string
    name: { value: string; synonyms: string[] }
  }> = []

  const append = (
    id: string,
    displayName: string,
    aliases: readonly string[],
  ): void => {
    if (values.length >= MAX_DYNAMIC_ENTITY_VALUES) {
      return
    }
    const value = displayName.trim()
    if (value === '') {
      return
    }
    values.push({
      id,
      name: {
        value,
        synonyms: uniqueNonEmptyAliases(aliases),
      },
    })
  }

  for (const agent of snapshot.agents) {
    append(`agent:${agent.id}`, agent.displayName, agent.aliases)
  }
  for (const workspace of snapshot.workspaces) {
    append(
      `workspace:${workspace.id}`,
      workspace.displayName,
      workspace.aliases,
    )
  }

  if (values.length === 0) {
    return undefined
  }

  return {
    type: 'Dialog.UpdateDynamicEntities',
    updateBehavior: 'REPLACE',
    types: [
      {
        name: TARGET_ENTITY_SLOT_TYPE,
        values,
      },
    ],
  }
}
