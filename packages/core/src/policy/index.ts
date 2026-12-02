import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { BridgeConfig, WorkspaceConfig } from "../config/index.js";
import type { SecurityMode } from "../contracts/index.js";
import { PolicyError } from "../errors.js";

/** Verbal PINs are exactly 4 ASCII digits (matching AMAZON.FOUR_DIGIT_NUMBER). */
export const PIN_FORMAT_REGEX = /^\d{4}$/;

/** scrypt output length in bytes (hex encoded to 64 characters). */
const PIN_HASH_BYTES = 32;

/**
 * Resolves the effective security mode for an (agent, workspace) pair.
 *
 * Precedence: workspace override > agent setting > global default > read-only.
 */
export function resolveEffectiveSecurityMode(
  config: BridgeConfig,
  agentId: string,
  workspaceId: string | null
): SecurityMode {
  if (workspaceId !== null) {
    const override = config.workspaces[workspaceId]?.securityModeOverrides?.[agentId];
    if (override !== undefined) {
      return override;
    }
  }

  const agentMode = config.agents[agentId]?.securityMode;
  if (agentMode !== undefined) {
    return agentMode;
  }

  return config.defaults.securityMode ?? "read-only";
}

/**
 * @deprecated Phase 1 name kept for backward compatibility. Phase 2 allows all
 * three modes; only truly unknown runtime values fail closed.
 */
export function assertPhase1PolicyAllowed(mode: SecurityMode): void {
  if (mode !== "read-only" && mode !== "confirm-write" && mode !== "auto") {
    throw new PolicyError("POLICY_UNKNOWN_SECURITY_MODE", `Unknown security mode: ${String(mode)}`);
  }
}

/**
 * Hashes a verbal PIN with scrypt and a random 16-byte salt. Both values are
 * stored hex-encoded in `config.json`; the PIN itself is never persisted.
 */
export function hashPin(
  pin: string,
  saltHex?: string
): { pinHash: string; pinSalt: string } {
  const normalized = pin.trim();
  if (!PIN_FORMAT_REGEX.test(normalized)) {
    throw new PolicyError("PIN_INVALID_FORMAT", "PIN must be exactly 4 digits");
  }
  const pinSalt = saltHex ?? randomBytes(16).toString("hex");
  const pinHash = scryptSync(normalized, Buffer.from(pinSalt, "hex"), PIN_HASH_BYTES).toString(
    "hex"
  );
  return { pinHash, pinSalt };
}

/**
 * Constant-time PIN verification. Malformed input or configuration returns
 * `false` instead of throwing, so callers always fail closed.
 */
export function verifyPin(pin: string, pinHash: string, pinSalt: string): boolean {
  const normalized = pin.trim();
  if (!PIN_FORMAT_REGEX.test(normalized)) {
    return false;
  }
  try {
    const expected = Buffer.from(pinHash, "hex");
    const actual = scryptSync(normalized, Buffer.from(pinSalt, "hex"), PIN_HASH_BYTES);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

export class PolicyEngine {
  private readonly config: BridgeConfig;

  constructor(config: BridgeConfig) {
    this.config = config;
  }

  resolve(agentId: string, workspaceId: string | null): SecurityMode {
    return resolveEffectiveSecurityMode(this.config, agentId, workspaceId);
  }

  /** All three Phase 2 security modes are executable; confirm-write is gated by PIN. */
  isAllowed(mode: SecurityMode): boolean {
    return mode === "read-only" || mode === "confirm-write" || mode === "auto";
  }

  assertAllowed(mode: SecurityMode): void {
    assertPhase1PolicyAllowed(mode);
  }

  hasConfiguredPin(): boolean {
    return Boolean(this.config.security.pinHash && this.config.security.pinSalt);
  }

  verifyUserPin(pin: string): boolean {
    const pinHash = this.config.security.pinHash;
    const pinSalt = this.config.security.pinSalt;
    if (pinHash === undefined || pinSalt === undefined) {
      return false;
    }
    return verifyPin(pin, pinHash, pinSalt);
  }
}

export interface WritableWorkspaceSuggestion {
  id: string;
  spokenName: string;
}

/**
 * True when `child` is equal to or nested inside `parent`. Uses only path
 * arithmetic (`relative`) so `/repo/app2` is not treated as inside `/repo/app`.
 */
function isWithin(parent: string, child: string): boolean {
  const relativePath = relative(resolve(parent), resolve(child));
  if (relativePath === "") {
    return true;
  }
  return (
    relativePath !== ".." &&
    !relativePath.startsWith(`..${sep}`) &&
    !isAbsolute(relativePath)
  );
}

function pathsRelated(first: string, second: string): boolean {
  return isWithin(first, second) || isWithin(second, first);
}

/** First non-empty alias (trimmed), otherwise the trimmed display name. */
function workspaceSpokenName(workspace: WorkspaceConfig): string {
  for (const alias of workspace.aliases) {
    const trimmed = alias.trim();
    if (trimmed !== "") {
      return trimmed;
    }
  }
  return workspace.displayName.trim();
}

function writableModeRank(mode: SecurityMode): number {
  return mode === "confirm-write" ? 0 : 1;
}

/**
 * Deterministically picks the best writable workspace to suggest after a
 * `READ_ONLY_WRITE_DENIED` failure. Pure: no filesystem, network or database
 * access, and it never returns the workspace the failed job already used.
 *
 * Ranking: `confirm-write` before `auto`, then a path relationship (equal,
 * ancestor or descendant) with the failed workspace, then configuration order.
 * The suggestion is spoken guidance only; it never mutates router context.
 */
export function suggestWritableWorkspace(
  config: BridgeConfig,
  agentId: string,
  currentWorkspaceId: string | null
): WritableWorkspaceSuggestion | null {
  const currentPath =
    currentWorkspaceId !== null ? config.workspaces[currentWorkspaceId]?.path : undefined;

  const best = Object.entries(config.workspaces)
    .map(([id, workspace], order) => ({
      id,
      spokenName: workspaceSpokenName(workspace),
      mode: resolveEffectiveSecurityMode(config, agentId, id),
      related: currentPath !== undefined && pathsRelated(currentPath, workspace.path),
      order,
    }))
    .filter((candidate) => candidate.id !== currentWorkspaceId)
    .filter((candidate) => candidate.mode !== "read-only")
    .sort(
      (first, second) =>
        writableModeRank(first.mode) - writableModeRank(second.mode) ||
        Number(second.related) - Number(first.related) ||
        first.order - second.order
    )
    .at(0);

  return best === undefined ? null : { id: best.id, spokenName: best.spokenName };
}
