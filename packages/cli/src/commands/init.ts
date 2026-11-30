import { chmodSync, cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  hashPin,
  PIN_FORMAT_REGEX,
  parseConfig,
  resolveConfigPath,
} from "@any-agent-alexa/core";
import { getSkillPackageDir } from "@any-agent-alexa/alexa-skill";

const AGENTS = [
  "claude-code",
  "opencode",
  "codex",
  "hermes",
  "http-agent",
  "acp",
  "generic-cli",
] as const;
type AgentKind = (typeof AGENTS)[number];

const LOCALES = ["es-ES", "es-MX", "es-US", "en-US"] as const;
type Locale = (typeof LOCALES)[number];

export interface InitOptions {
  configPath?: string;
  nonInteractive?: boolean;
  agent?: string;
  locale?: string;
  appId?: string;
  userId?: string;
  workspace?: string;
  force?: boolean;
  /** Optional verbal PIN to hash into `config.security` during init. */
  pin?: string;
  /** Test/embedding hook; defaults to console.log. */
  log?: (line: string) => void;
}

function isAgentKind(value: string): value is AgentKind {
  return (AGENTS as readonly string[]).includes(value);
}

function isLocale(value: string): value is Locale {
  return (LOCALES as readonly string[]).includes(value);
}

interface AgentTemplate {
  displayName: string;
  aliases: string[];
  driverConfig: Record<string, unknown>;
  note?: string;
}

function agentTemplate(kind: AgentKind): AgentTemplate {
  switch (kind) {
    case "claude-code":
      return { displayName: "Claude Code", aliases: ["claude"], driverConfig: {} };
    case "opencode":
      return { displayName: "OpenCode", aliases: ["open code"], driverConfig: {} };
    case "codex":
      return { displayName: "Codex", aliases: ["codex"], driverConfig: {} };
    case "hermes":
      return {
        displayName: "Hermes",
        aliases: ["hermes"],
        driverConfig: { hermesBinary: "hermes", transport: "acp" },
      };
    case "http-agent":
      return {
        displayName: "HTTP Agent",
        aliases: ["http", "openclaw", "open claw"],
        driverConfig: { baseUrl: "http://127.0.0.1:8080", mode: "webhook" },
        note: "Edit the http-agent driverConfig.baseUrl/headers to point at OpenClaw or your remote agent.",
      };
    case "acp":
      return {
        displayName: "ACP Agent",
        aliases: ["acp"],
        driverConfig: { command: "claude-code-acp" },
        note: "Edit the ACP agent driverConfig.command to match your ACP binary.",
      };
    case "generic-cli":
      return {
        displayName: "Generic CLI",
        aliases: ["generic", "cli"],
        driverConfig: { command: "echo", argsTemplate: ["{{prompt}}"] },
        note: "Edit the generic-cli driverConfig.command/argsTemplate to match your CLI agent.",
      };
  }
}

async function askText(
  rl: ReturnType<typeof createInterface>,
  label: string,
  fallback?: string
): Promise<string> {
  const suffix = fallback !== undefined && fallback !== "" ? ` [${fallback}]` : "";
  const answer = (await rl.question(`${label}${suffix}: `)).trim();
  return answer === "" ? (fallback ?? "") : answer;
}

/**
 * `any-agent-alexa init`: writes a fail-closed config (never allow-all) and
 * copies the ASK CLI v2 skill package next to it.
 */
export async function runInit(options: InitOptions = {}): Promise<number> {
  const log = options.log ?? ((line: string) => console.log(line));
  const interactive =
    options.nonInteractive !== true && process.stdin.isTTY === true;

  let appId = options.appId?.trim() ?? "";
  let userId = options.userId?.trim() ?? "";
  let agent = options.agent ?? "claude-code";
  let locale = options.locale ?? "es-ES";
  let workspace = options.workspace?.trim() ?? "";

  const configPath = resolveConfigPath(options.configPath);
  const explicitConfigPath =
    options.configPath !== undefined && options.configPath.trim() !== "";
  const configDir = dirname(configPath);

  if (existsSync(configPath) && options.force !== true) {
    log(`Refusing to overwrite existing config at ${configPath}. Use --force to replace it.`);
    return 1;
  }

  if (interactive) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      appId = await askText(rl, "Alexa Skill applicationId", appId || undefined);
      userId = await askText(rl, "Allowed Alexa userId", userId || undefined);
      agent = await askText(
        rl,
        "Default agent driver (claude-code/opencode/codex/hermes/http-agent/acp/generic-cli)",
        agent
      );
      locale = await askText(rl, "Default locale (es-ES/es-MX/es-US/en-US)", locale);
      workspace = await askText(
        rl,
        "Workspace path (optional, press Enter to skip)",
        workspace || undefined
      );
    } finally {
      rl.close();
    }
  }

  if (appId === "" || userId === "") {
    log(
      "--non-interactive requires --app-id and --user-id (fail-closed: no allow-all defaults)."
    );
    return 1;
  }
  if (!isAgentKind(agent)) {
    log(`Invalid --agent "${agent}". Expected one of: ${AGENTS.join(", ")}.`);
    return 1;
  }
  if (!isLocale(locale)) {
    log(`Invalid --locale "${locale}". Expected one of: ${LOCALES.join(", ")}.`);
    return 1;
  }

  let security: Record<string, string> | undefined;
  const pin = options.pin?.trim();
  if (pin !== undefined && pin !== "") {
    if (!PIN_FORMAT_REGEX.test(pin)) {
      log("Invalid --pin: expected 4 ASCII digits.");
      return 1;
    }
    try {
      security = hashPin(pin);
    } catch (error) {
      log((error as Error).message);
      return 1;
    }
  }

  const template = agentTemplate(agent);
  const workspacePath = workspace === "" ? undefined : resolve(workspace);
  const workspaceId = "default";
  const defaults: Record<string, unknown> = {
    agentId: agent,
    securityMode: "read-only",
    jobTimeoutMs: 300000,
  };
  if (workspacePath !== undefined) {
    defaults["workspaceId"] = workspaceId;
  }

  const configInput = {
    version: 1,
    server: { host: "127.0.0.1", port: 3456 },
    localApi: { enabled: true, host: "127.0.0.1", port: 3457 },
    alexa: {
      applicationId: appId,
      allowedUserIds: [userId],
      defaultLocale: locale,
      syncBudgetMs: 5000,
      devBypassSignature: false,
    },
    storage: explicitConfigPath
      ? { dbPath: resolve(configDir, "bridge.db") }
      : {},
    defaults,
    voice: {},
    ...(security !== undefined ? { security } : {}),
    agents: {
      [agent]: {
        driver: agent,
        displayName: template.displayName,
        aliases: template.aliases,
        enabled: true,
        securityMode: "read-only",
        driverConfig: template.driverConfig,
      },
    },
    workspaces:
      workspacePath !== undefined
        ? {
            [workspaceId]: {
              path: workspacePath,
              displayName: basename(workspacePath) || "Workspace",
              aliases: [basename(workspacePath) || "workspace"],
              defaultAgentId: agent,
              securityModeOverrides: {},
            },
          }
        : {},
  };

  let config;
  try {
    config = parseConfig(configInput);
  } catch (error) {
    log(`Generated config failed validation: ${(error as Error).message}`);
    return 1;
  }

  const configDirExisted = existsSync(configDir);
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  if (!configDirExisted) {
    chmodSync(configDir, 0o700);
  }

  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  chmodSync(configPath, 0o600);

  let skillPackagePath: string | undefined;
  try {
    skillPackagePath = resolve(configDir, "skill-package");
    cpSync(getSkillPackageDir(), skillPackagePath, { recursive: true, force: true });
  } catch (error) {
    log(`Config written, but copying skill-package failed: ${(error as Error).message}`);
    return 1;
  }

  log(`Config written to ${configPath} (mode 0600).`);
  log(`Skill package copied to ${skillPackagePath}.`);
  if (template.note !== undefined) {
    log(`Note: ${template.note}`);
  }
  log("");
  log("Next steps:");
  log("  1. Import the skill-package/ folder in the Alexa Developer Console (or ask-cli).");
  log(`  2. Set the skill endpoint to https://<your-tunnel>/alexa.`);
  log(`  3. Start the bridge: any-agent-alexa start --config ${configPath}`);
  log("  4. Expose the webhook locally:");
  log("       cloudflared tunnel --url http://127.0.0.1:3456");
  log("       tailscale funnel 3456");
  log("  5. Enable development mode for your Echo devices in the Alexa console.");

  return 0;
}
