import type { BridgeConfig } from "../config/index.js";
import type { SecurityMode } from "../contracts/index.js";
import { PolicyError } from "../errors.js";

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
 * Phase 1 fails closed for `confirm-write`: the verbal PIN gate arrives in
 * Phase 2, so no write-capable target may execute without approval support.
 */
export function assertPhase1PolicyAllowed(mode: SecurityMode): void {
  if (mode === "confirm-write") {
    throw new PolicyError(
      "POLICY_CONFIRM_WRITE_UNSUPPORTED_IN_PHASE1",
      "confirm-write mode requires Phase 2 verbal PIN confirmation and is blocked in Phase 1."
    );
  }
  if (mode !== "read-only" && mode !== "auto") {
    throw new PolicyError("POLICY_UNKNOWN_SECURITY_MODE", `Unknown security mode: ${String(mode)}`);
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

  assertAllowed(mode: SecurityMode): void {
    assertPhase1PolicyAllowed(mode);
  }

  isAllowed(mode: SecurityMode): boolean {
    return mode === "read-only" || mode === "auto";
  }
}
