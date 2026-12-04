import { z } from 'zod'
import {
  detectOpenCodeVersion,
  isSupportedOpenCodeVersion,
  OPENCODE_VERSION_FLOORS,
  type DetectVersionOptions,
  type VersionDetectionResult,
} from './version.js'

export const OpenCodeVersionPreferenceSchema = z.enum(['auto', '1', '2'])
export const OpenCodeTransportPreferenceSchema = z.enum(['auto', 'http', 'acp'])

export type OpenCodeVersionPreference = z.infer<
  typeof OpenCodeVersionPreferenceSchema
>
export type OpenCodeTransportPreference = z.infer<
  typeof OpenCodeTransportPreferenceSchema
>
export type OpenCodeTransport = 'http' | 'acp'

export interface OpenCodeSelection {
  binary: string
  version: string
  major: 1 | 2
  transport: OpenCodeTransport
  reason: string
}

export type OpenCodeSelectionErrorCode =
  | 'OPENCODE_BINARY_NOT_FOUND'
  | 'OPENCODE_VERSION_UNSUPPORTED'
  | 'OPENCODE_VERSION_MISMATCH'
  | 'OPENCODE_TRANSPORT_MISMATCH'
  | 'OPENCODE_CONFIG_INVALID'

export type OpenCodeSelectionResult =
  | ({ ok: true } & OpenCodeSelection)
  | {
      ok: false
      code: OpenCodeSelectionErrorCode
      message: string
      binary: string
      detected?: { version: string; major: number }
    }

export interface SelectTransportOptions extends DetectVersionOptions {
  binary: string
  version: OpenCodeVersionPreference
  transport: OpenCodeTransportPreference
  detect?: (binary: string) => Promise<VersionDetectionResult>
}

function buildReason(
  version: string,
  transport: OpenCodeTransport,
  versionPreference: OpenCodeVersionPreference,
  transportPreference: OpenCodeTransportPreference,
): string {
  if (transport === 'acp') {
    const why =
      transportPreference === 'acp'
        ? 'transport=acp'
        : versionPreference === 'auto'
          ? 'auto for OpenCode 2.x'
          : 'selected for the installed version'
    return `OpenCode ${version} selected ACP (${why})`
  }
  const why =
    transportPreference === 'http'
      ? 'transport=http'
      : versionPreference === 'auto'
        ? 'auto for OpenCode 1.x'
        : 'selected for the installed version'
  return `OpenCode ${version} selected HTTP+SSE (${why})`
}

/**
 * Implements the version/transport decision matrix. Detection is mandatory:
 * unknown or below-floor versions fail closed, and HTTP is never used against
 * a detected OpenCode 2.x.
 */
export async function selectOpenCodeTransport(
  options: SelectTransportOptions,
): Promise<OpenCodeSelectionResult> {
  const detect =
    options.detect ??
    ((binary: string) =>
      detectOpenCodeVersion(binary, {
        ...(options.timeoutMs !== undefined
          ? { timeoutMs: options.timeoutMs }
          : {}),
        ...(options.runner !== undefined ? { runner: options.runner } : {}),
      }))
  const detected = await detect(options.binary)

  if (!detected.ok) {
    return {
      ok: false,
      code:
        detected.code === 'OPENCODE_BINARY_NOT_FOUND'
          ? 'OPENCODE_BINARY_NOT_FOUND'
          : 'OPENCODE_VERSION_UNSUPPORTED',
      message: detected.reason,
      binary: options.binary,
    }
  }

  if (!isSupportedOpenCodeVersion(detected.parsed)) {
    return {
      ok: false,
      code: 'OPENCODE_VERSION_UNSUPPORTED',
      message:
        `OpenCode ${detected.version} is not supported. ` +
        `Use 1.x >= ${OPENCODE_VERSION_FLOORS[1]} or 2.x >= ${OPENCODE_VERSION_FLOORS[2]}.`,
      binary: options.binary,
      detected: { version: detected.version, major: detected.major },
    }
  }

  if (detected.major !== 1 && detected.major !== 2) {
    return {
      ok: false,
      code: 'OPENCODE_VERSION_UNSUPPORTED',
      message: `OpenCode major version ${detected.major} is not supported.`,
      binary: options.binary,
      detected: { version: detected.version, major: detected.major },
    }
  }
  const major = detected.major

  if (options.version === '1' && major !== 1) {
    return {
      ok: false,
      code: 'OPENCODE_VERSION_MISMATCH',
      message:
        `driverConfig.version=1, but "${options.binary}" is OpenCode ${detected.version}. ` +
        'Use version=auto/2 or point opencodeBinary at an OpenCode 1.x binary.',
      binary: options.binary,
      detected: { version: detected.version, major },
    }
  }
  if (options.version === '2' && major !== 2) {
    return {
      ok: false,
      code: 'OPENCODE_VERSION_MISMATCH',
      message:
        `driverConfig.version=2, but "${options.binary}" is OpenCode ${detected.version}. ` +
        'Use version=auto/1 or point opencodeBinary at an OpenCode 2.x binary.',
      binary: options.binary,
      detected: { version: detected.version, major },
    }
  }

  if (options.transport === 'http' && major === 2) {
    return {
      ok: false,
      code: 'OPENCODE_TRANSPORT_MISMATCH',
      message:
        `driverConfig.transport=http requires OpenCode 1.x, but "${options.binary}" is ` +
        `${detected.version}. Use transport=auto or transport=acp (opencode acp).`,
      binary: options.binary,
      detected: { version: detected.version, major },
    }
  }

  const transport: OpenCodeTransport =
    options.transport === 'acp'
      ? 'acp'
      : options.transport === 'http'
        ? 'http'
        : major === 2
          ? 'acp'
          : 'http'

  return {
    ok: true,
    binary: options.binary,
    version: detected.version,
    major,
    transport,
    reason: buildReason(
      detected.version,
      transport,
      options.version,
      options.transport,
    ),
  }
}
