import type { BridgeConfig } from "@any-agent-alexa/core";
import { AgentWorkspaceResolver, JobManager, SqliteStore } from "@any-agent-alexa/core";
import { DriverRegistry, createDefaultRegistry } from "@any-agent-alexa/drivers";
import { AskSdkAlexaVerifier, createBridgeSkill, type AlexaSkill } from "@any-agent-alexa/alexa-skill";

export interface BridgeRuntime {
  config: BridgeConfig;
  store: SqliteStore;
  registry: DriverRegistry;
  resolver: AgentWorkspaceResolver;
  jobManager: JobManager;
  skill: AlexaSkill;
  verifier: AskSdkAlexaVerifier;
}

export interface CreateBridgeRuntimeOptions {
  store?: SqliteStore;
  registry?: DriverRegistry;
  /** Optional ASK verifier/skill overrides for tests and embedding. */
  verifier?: AskSdkAlexaVerifier;
  skill?: AlexaSkill;
}

/**
 * Wires core + drivers + alexa-skill into a ready-to-serve runtime and
 * validates every enabled agent's `driverConfig` at startup.
 */
export function createBridgeRuntime(
  config: BridgeConfig,
  options: CreateBridgeRuntimeOptions = {}
): BridgeRuntime {
  const registry = options.registry ?? createDefaultRegistry();

  for (const [agentId, agent] of Object.entries(config.agents)) {
    if (!agent.enabled) {
      continue;
    }
    try {
      registry.validateDriverConfig(agent.driver, agent.driverConfig);
    } catch (error) {
      throw new Error(
        `Invalid configuration for agent "${agentId}" (${agent.driver}): ${(error as Error).message}`
      );
    }
  }

  const store = options.store ?? new SqliteStore(config.storage.dbPath);
  const resolver = new AgentWorkspaceResolver(config, store);
  const jobManager = new JobManager({ config, store, resolver, registry });
  const skill =
    options.skill ??
    createBridgeSkill(jobManager, {
      defaultLocale: config.alexa.defaultLocale,
      progressiveResponse: config.alexa.progressiveResponse,
    });
  const verifier =
    options.verifier ??
    new AskSdkAlexaVerifier({
      applicationId: config.alexa.applicationId,
      allowedUserIds: config.alexa.allowedUserIds,
      devBypassSignature: config.alexa.devBypassSignature,
    });

  return { config, store, registry, resolver, jobManager, skill, verifier };
}
