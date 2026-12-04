import { lstatSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ConfigError } from '@any-agent-alexa/core'
import { z } from 'zod'

export const SetupStageSchema = z.enum([
  'local_ready',
  'console_ready',
  'pairing',
])

export const SetupStateSchema = z.object({
  version: z.literal(1),
  stage: SetupStageSchema,
  draft: z.record(z.string(), z.unknown()),
  applicationId: z.string().trim().min(1).optional(),
  allowedUserIds: z.array(z.string().trim().min(1)).default([]),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
})

export type SetupStage = z.infer<typeof SetupStageSchema>
export type SetupState = z.infer<typeof SetupStateSchema>

export function resolveSetupStatePath(configPath: string): string {
  return join(dirname(configPath), 'setup.json')
}

export function loadSetupState(path: string): SetupState | null {
  let stat
  try {
    stat = lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null
    }
    throw new ConfigError(
      'SETUP_STATE_READ_FAILED',
      `Cannot inspect setup state at ${path}: ${(error as Error).message}`,
    )
  }
  if (stat.isSymbolicLink()) {
    throw new ConfigError(
      'SETUP_STATE_SYMLINK_REFUSED',
      `Refusing to use a symbolic link as setup state: ${path}`,
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new ConfigError(
      'SETUP_STATE_INVALID',
      `Cannot read setup state at ${path}: ${(error as Error).message}`,
    )
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ConfigError(
      'SETUP_STATE_INVALID',
      `Setup state at ${path} must be a JSON object`,
    )
  }
  const result = SetupStateSchema.safeParse(parsed)
  if (!result.success) {
    throw new ConfigError(
      'SETUP_STATE_INVALID',
      `Setup state at ${path} is invalid: ${result.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ')}`,
    )
  }
  return result.data
}

export function makeSetupState(input: {
  stage: SetupStage
  draft: Record<string, unknown>
  applicationId?: string
  allowedUserIds?: string[]
  createdAt?: string
  now?: Date
}): SetupState {
  const now = (input.now ?? new Date()).toISOString()
  return {
    version: 1,
    stage: input.stage,
    draft: input.draft,
    ...(input.applicationId !== undefined && input.applicationId.trim() !== ''
      ? { applicationId: input.applicationId.trim() }
      : {}),
    allowedUserIds: [
      ...new Set(
        (input.allowedUserIds ?? [])
          .map((userId) => userId.trim())
          .filter(Boolean),
      ),
    ],
    createdAt: input.createdAt ?? now,
    updatedAt: now,
  }
}

export function serializeSetupState(state: SetupState): string {
  return `${JSON.stringify(state, null, 2)}\n`
}
