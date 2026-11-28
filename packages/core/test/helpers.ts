import { parseConfig, type BridgeConfig } from "../src/index.js";

export function baseConfigInput(): Record<string, unknown> {
  return {
    version: 1,
    server: { host: "127.0.0.1", port: 3456 },
    localApi: { enabled: true, host: "127.0.0.1", port: 3457 },
    alexa: {
      applicationId: "amzn1.ask.skill.test",
      allowedUserIds: ["amzn1.ask.account.test"],
    },
    agents: {
      claude: {
        driver: "claude-code",
        displayName: "Claude Code",
        aliases: ["claude"],
        enabled: true,
        driverConfig: {},
      },
    },
    workspaces: {},
  };
}

export function makeConfig(
  mutate?: (input: Record<string, unknown>) => void
): BridgeConfig {
  const input = baseConfigInput();
  mutate?.(input);
  return parseConfig(input, {});
}
