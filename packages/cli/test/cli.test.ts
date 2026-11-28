import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runInit } from "../src/commands/init.js";
import { diagnose, runDoctor } from "../src/commands/doctor.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aaa-cli-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fileMode(path: string): number {
  return statSync(path).mode & 0o777;
}

function makeExecutable(path: string, body: string): string {
  writeFileSync(path, body, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

function writeCliConfig(
  dir: string,
  options: { command?: string; devBypassSignature?: boolean; securityMode?: string } = {}
): string {
  const dbPath = join(dir, "bridge.db");
  const config = {
    version: 1,
    server: { host: "127.0.0.1", port: 3456 },
    localApi: { enabled: true, host: "127.0.0.1", port: 3457 },
    alexa: {
      applicationId: "amzn1.ask.skill.test",
      allowedUserIds: ["amzn1.ask.account.test"],
      defaultLocale: "en-US",
      devBypassSignature: options.devBypassSignature ?? false,
    },
    storage: { dbPath },
    defaults: { agentId: "claude", securityMode: options.securityMode ?? "read-only" },
    agents: {
      claude: {
        driver: "generic-cli",
        displayName: "Claude",
        aliases: ["claude"],
        enabled: true,
        driverConfig: {
          command: options.command ?? process.execPath,
          argsTemplate: ["{{prompt}}"],
        },
      },
    },
    workspaces: {},
  };
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify(config));
  return path;
}

describe("any-agent-alexa init", () => {
  it("writes a 0600 config and copies the skill package", async () => {
    const dir = tempDir();
    const configPath = join(dir, "nested", "config.json");
    const workspace = join(dir, "workspace");
    mkdirSync(workspace);
    const lines: string[] = [];

    const code = await runInit({
      configPath,
      nonInteractive: true,
      appId: "amzn1.ask.skill.test",
      userId: "amzn1.ask.account.test",
      agent: "generic-cli",
      locale: "es-ES",
      workspace,
      log: (line) => lines.push(line),
    });

    expect(code).toBe(0);
    expect(existsSync(configPath)).toBe(true);
    expect(fileMode(configPath)).toBe(0o600);
    expect(fileMode(join(dir, "nested"))).toBe(0o700);

    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      alexa: { applicationId: string; allowedUserIds: string[]; defaultLocale: string };
      defaults: { agentId: string; workspaceId?: string };
      agents: Record<string, { driver: string }>;
      workspaces: Record<string, { path: string }>;
    };
    expect(config.alexa.applicationId).toBe("amzn1.ask.skill.test");
    expect(config.alexa.allowedUserIds).toEqual(["amzn1.ask.account.test"]);
    expect(config.alexa.defaultLocale).toBe("es-ES");
    expect(config.defaults.agentId).toBe("generic-cli");
    expect(config.agents["generic-cli"]?.driver).toBe("generic-cli");
    expect(config.defaults.workspaceId).toBe("default");
    expect(config.workspaces["default"]?.path).toBe(workspace);

    const skillPackage = join(dir, "nested", "skill-package");
    expect(existsSync(join(skillPackage, "skill.json"))).toBe(true);
    expect(existsSync(join(skillPackage, "interactionModels", "custom", "es-ES.json"))).toBe(true);
    expect(lines.join("\n")).toContain("Alexa Developer Console");
  });

  it("refuses to overwrite without --force", async () => {
    const dir = tempDir();
    const configPath = join(dir, "config.json");
    const base = {
      configPath,
      nonInteractive: true,
      appId: "amzn1.ask.skill.test",
      userId: "amzn1.ask.account.test",
      agent: "generic-cli",
      log: () => undefined,
    };
    expect(await runInit(base)).toBe(0);
    const before = readFileSync(configPath, "utf8");
    expect(await runInit({ ...base, appId: "amzn1.ask.skill.changed" })).toBe(1);
    expect(readFileSync(configPath, "utf8")).toBe(before);
    expect(await runInit({ ...base, appId: "amzn1.ask.skill.changed", force: true })).toBe(0);
    expect(readFileSync(configPath, "utf8")).toContain("amzn1.ask.skill.changed");
  });

  it("fails closed without --app-id/--user-id in non-interactive mode", async () => {
    const dir = tempDir();
    const configPath = join(dir, "config.json");
    const lines: string[] = [];
    const code = await runInit({
      configPath,
      nonInteractive: true,
      agent: "generic-cli",
      log: (line) => lines.push(line),
    });
    expect(code).toBe(1);
    expect(existsSync(configPath)).toBe(false);
    expect(lines.join(" ")).toContain("--app-id");
  });

  it("rejects an unknown agent", async () => {
    const dir = tempDir();
    const code = await runInit({
      configPath: join(dir, "config.json"),
      nonInteractive: true,
      appId: "app",
      userId: "user",
      agent: "codex",
      log: () => undefined,
    });
    expect(code).toBe(1);
  });
});

describe("any-agent-alexa doctor", () => {
  it("passes end-to-end against init output and a fake generic-cli binary", async () => {
    const dir = tempDir();
    const binary = makeExecutable(join(dir, "agent.mjs"), "#!/usr/bin/env node\nprocess.exit(0);\n");
    const configPath = writeCliConfig(dir, { command: binary });
    const lines: string[] = [];

    const code = await runDoctor({
      configPath,
      json: true,
      log: (line) => lines.push(line),
    });

    expect(code).toBe(0);
    const report = JSON.parse(lines.join("\n")) as {
      ok: boolean;
      checks: Array<{ name: string; status: string }>;
    };
    expect(report.ok).toBe(true);
    expect(report.checks.find((check) => check.name === "node-runtime")?.status).toBe("pass");
    expect(report.checks.find((check) => check.name === "config")?.status).toBe("pass");
    expect(report.checks.find((check) => check.name === "sqlite")?.status).toBe("pass");
    expect(report.checks.find((check) => check.name === "driver:claude")?.status).toBe("pass");
    expect(report.checks.every((check) => check.status !== "fail")).toBe(true);
  });

  it("passes against an init-generated config", async () => {
    const dir = tempDir();
    const configPath = join(dir, "config.json");
    const initCode = await runInit({
      configPath,
      nonInteractive: true,
      appId: "amzn1.ask.skill.test",
      userId: "amzn1.ask.account.test",
      agent: "generic-cli",
      log: () => undefined,
    });
    expect(initCode).toBe(0);
    const initConfig = JSON.parse(readFileSync(configPath, "utf8")) as {
      storage: Record<string, unknown>;
      agents: Record<string, { driverConfig: Record<string, unknown> }>;
    };
    initConfig.storage["dbPath"] = join(dir, "bridge.db");
    initConfig.agents["generic-cli"]!.driverConfig["command"] = process.execPath;
    writeFileSync(configPath, JSON.stringify(initConfig));

    const report = await diagnose({ configPath });
    expect(report.ok).toBe(true);
  });

  it("fails for a missing config and reports skipped checks", async () => {
    const dir = tempDir();
    const report = await diagnose({ configPath: join(dir, "missing.json") });
    expect(report.ok).toBe(false);
    expect(report.checks.find((check) => check.name === "config")?.status).toBe("fail");
    expect(report.checks.find((check) => check.name === "security:allowlist")?.detail).toContain(
      "Skipped"
    );
  });

  it("fails for invalid JSON and for fail-open security settings", async () => {
    const dir = tempDir();
    const invalid = join(dir, "invalid.json");
    writeFileSync(invalid, "{not json");
    expect((await diagnose({ configPath: invalid })).ok).toBe(false);

    const insecure = writeCliConfig(dir, { devBypassSignature: true });
    const insecureReport = await diagnose({ configPath: insecure });
    expect(insecureReport.ok).toBe(false);
    expect(
      insecureReport.checks.find((check) => check.name === "security:signature-bypass")?.status
    ).toBe("fail");
  });

  it("fails when an enabled agent uses confirm-write", async () => {
    const dir = tempDir();
    const configPath = writeCliConfig(dir, { securityMode: "confirm-write" });
    const report = await diagnose({ configPath });
    expect(report.ok).toBe(false);
    expect(report.checks.find((check) => check.name === "security:confirm-write")?.status).toBe(
      "fail"
    );
  });

  it("fails when the driver binary is missing", async () => {
    const dir = tempDir();
    const configPath = writeCliConfig(dir, { command: join(dir, "missing-binary") });
    const report = await diagnose({ configPath });
    expect(report.ok).toBe(false);
    expect(report.checks.find((check) => check.name === "driver:claude")?.status).toBe("fail");
  });

  it("returns exit code 1 from runDoctor on failure", async () => {
    const dir = tempDir();
    expect(
      await runDoctor({
        configPath: join(dir, "missing.json"),
        json: true,
        log: () => undefined,
      })
    ).toBe(1);
  });
});
