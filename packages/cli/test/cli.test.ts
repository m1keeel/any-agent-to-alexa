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
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteStore, hashPin, verifyPin, type JobRecord } from "@any-agent-alexa/core";
import { runInit } from "../src/commands/init.js";
import { runStart } from "../src/commands/start.js";
import { runSetPin } from "../src/commands/set-pin.js";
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

async function freePort(): Promise<number> {
  return await new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

function writeCliConfig(
  dir: string,
  options: {
    command?: string;
    devBypassSignature?: boolean;
    securityMode?: string;
    serverPort?: number;
    localPort?: number;
    pin?: string;
    driver?: "generic-cli" | "hermes";
    driverConfig?: Record<string, unknown>;
  } = {}
): string {
  const dbPath = join(dir, "bridge.db");
  const config = {
    version: 1,
    server: { host: "127.0.0.1", port: options.serverPort ?? 3456 },
    localApi: { enabled: true, host: "127.0.0.1", port: options.localPort ?? 3457 },
    alexa: {
      applicationId: "amzn1.ask.skill.test",
      allowedUserIds: ["amzn1.ask.account.test"],
      defaultLocale: "en-US",
      devBypassSignature: options.devBypassSignature ?? false,
    },
    storage: { dbPath },
    defaults: { agentId: "claude", securityMode: options.securityMode ?? "read-only" },
    ...(options.pin !== undefined ? { security: hashPin(options.pin) } : {}),
    agents: {
      claude: {
        driver: options.driver ?? "generic-cli",
        displayName: "Claude",
        aliases: ["claude"],
        enabled: true,
        driverConfig: options.driverConfig ?? {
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

function writeOpenCodeConfig(
  dir: string,
  binary: string,
  driverConfig: Record<string, unknown> = {}
): string {
  const path = writeCliConfig(dir);
  const config = JSON.parse(readFileSync(path, "utf8")) as {
    defaults: Record<string, unknown>;
    agents: Record<string, unknown>;
  };
  config.defaults["agentId"] = "opencode";
  config.agents = {
    opencode: {
      driver: "opencode",
      displayName: "OpenCode",
      aliases: ["opencode"],
      enabled: true,
      securityMode: "read-only",
      driverConfig: { opencodeBinary: binary, ...driverConfig },
    },
  };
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
      agent: "bogus",
      log: () => undefined,
    });
    expect(code).toBe(1);
  });

  it("configures the Phase 2 codex driver with a hashed PIN", async () => {
    const dir = tempDir();
    const configPath = join(dir, "config.json");
    const code = await runInit({
      configPath,
      nonInteractive: true,
      appId: "amzn1.ask.skill.test",
      userId: "amzn1.ask.account.test",
      agent: "codex",
      pin: "1234",
      log: () => undefined,
    });
    expect(code).toBe(0);
    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      agents: Record<string, { driver: string; displayName: string }>;
      security: { pinHash?: string; pinSalt?: string };
    };
    expect(config.agents["codex"]?.driver).toBe("codex");
    expect(config.agents["codex"]?.displayName).toBe("Codex");
    expect(config.security.pinHash).toBeDefined();
    expect(config.security.pinSalt).toBeDefined();
    expect(verifyPin("1234", config.security.pinHash ?? "", config.security.pinSalt ?? "")).toBe(
      true
    );
  });

  it("configures the http-agent (OpenClaw) template", async () => {
    const dir = tempDir();
    const configPath = join(dir, "config.json");
    expect(
      await runInit({
        configPath,
        nonInteractive: true,
        appId: "app",
        userId: "user",
        agent: "http-agent",
        log: () => undefined,
      })
    ).toBe(0);
    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      agents: Record<string, { driver: string; driverConfig: Record<string, string> }>;
    };
    expect(config.agents["http-agent"]?.driver).toBe("http-agent");
    expect(config.agents["http-agent"]?.driverConfig["mode"]).toBe("webhook");
  });

  it("accepts es-US as the default locale", async () => {
    const dir = tempDir();
    const configPath = join(dir, "config.json");
    const code = await runInit({
      configPath,
      nonInteractive: true,
      appId: "amzn1.ask.skill.test",
      userId: "amzn1.ask.account.test",
      agent: "generic-cli",
      locale: "es-US",
      log: () => undefined,
    });
    expect(code).toBe(0);
    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      alexa: { defaultLocale: string };
    };
    expect(config.alexa.defaultLocale).toBe("es-US");
    expect(
      existsSync(join(dir, "skill-package", "interactionModels", "custom", "es-US.json"))
    ).toBe(true);
  });

  it("rejects an invalid --pin", async () => {
    for (const pin of ["12", "12345", "12345678"]) {
      const dir = tempDir();
      const configPath = join(dir, "config.json");
      const lines: string[] = [];
      const code = await runInit({
        configPath,
        nonInteractive: true,
        appId: "app",
        userId: "user",
        agent: "codex",
        pin,
        log: (line) => lines.push(line),
      });
      expect(code).toBe(1);
      expect(existsSync(configPath)).toBe(false);
      expect(lines.join(" ")).toContain("4 ASCII digits");
    }
  });
});

describe("any-agent-alexa set-pin", () => {
  it("stores only a salted scrypt hash with 0600 permissions", async () => {
    const dir = tempDir();
    const configPath = writeCliConfig(dir);
    const code = await runSetPin({
      configPath,
      pin: "4321",
      log: () => undefined,
    });
    expect(code).toBe(0);
    expect(fileMode(configPath)).toBe(0o600);
    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      security: { pinHash?: string; pinSalt?: string; approvalTtlMs?: number };
      alexa: { applicationId: string };
    };
    expect(config.alexa.applicationId).toBe("amzn1.ask.skill.test");
    expect(config.security.pinHash).toMatch(/^[0-9a-f]{64}$/);
    expect(config.security.pinSalt).toMatch(/^[0-9a-f]{32}$/);
    expect(config.security.approvalTtlMs).toBeUndefined();
    expect(verifyPin("4321", config.security.pinHash ?? "", config.security.pinSalt ?? "")).toBe(
      true
    );
    expect(verifyPin("1234", config.security.pinHash ?? "", config.security.pinSalt ?? "")).toBe(
      false
    );
  });

  it("clears the PIN without disturbing other config", async () => {
    const dir = tempDir();
    const configPath = writeCliConfig(dir, { pin: "1234" });
    expect(await runSetPin({ configPath, clear: true, log: () => undefined })).toBe(0);
    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      security?: { pinHash?: string; pinSalt?: string };
      alexa: { applicationId: string };
    };
    expect(config.alexa.applicationId).toBe("amzn1.ask.skill.test");
    expect(config.security?.pinHash).toBeUndefined();
    expect(config.security?.pinSalt).toBeUndefined();
  });

  it("rejects invalid PINs and missing config files", async () => {
    const dir = tempDir();
    const configPath = writeCliConfig(dir);
    const before = readFileSync(configPath, "utf8");
    expect(await runSetPin({ configPath, pin: "abc", log: () => undefined })).toBe(1);
    expect(await runSetPin({ configPath, pin: "123", log: () => undefined })).toBe(1);
    expect(await runSetPin({ configPath, pin: "12345", log: () => undefined })).toBe(1);
    expect(await runSetPin({ configPath, pin: "12345678", log: () => undefined })).toBe(1);
    expect(readFileSync(configPath, "utf8")).toBe(before);
    expect(
      await runSetPin({ configPath: join(dir, "missing.json"), pin: "1234", log: () => undefined })
    ).toBe(1);
  });

  it("uses an injectable interactive prompt", async () => {
    const dir = tempDir();
    const configPath = writeCliConfig(dir);
    let promptLabel = "";
    const code = await runSetPin({
      configPath,
      log: () => undefined,
      prompt: async (label) => {
        promptLabel = label;
        return "9876";
      },
    });
    expect(code).toBe(0);
    expect(promptLabel).toContain("4-digit verbal PIN");
    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      security: { pinHash?: string; pinSalt?: string };
    };
    expect(verifyPin("9876", config.security.pinHash ?? "", config.security.pinSalt ?? "")).toBe(
      true
    );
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

  it("reports the detected OpenCode version and selected transport", async () => {
    const dir = tempDir();
    const opencode = fileURLToPath(
      new URL("../../drivers/test/fixtures/opencode-acp-mock.mjs", import.meta.url)
    );
    const configPath = writeOpenCodeConfig(dir, opencode);
    const report = await diagnose({ configPath });
    const check = report.checks.find((entry) => entry.name === "driver:opencode");

    expect(check?.status).toBe("pass");
    expect(check?.detail).toContain("binary=");
    expect(check?.detail).toContain("version=2.0.14");
    expect(check?.detail).toContain("transport=acp");
    expect(check?.detail.match(/selected ACP/g)).toHaveLength(1);
  });

  it("warns when requireMidRunPin is set on an OpenCode 2.x ACP agent", async () => {
    const dir = tempDir();
    const opencode = fileURLToPath(
      new URL("../../drivers/test/fixtures/opencode-acp-mock.mjs", import.meta.url)
    );
    const configPath = writeOpenCodeConfig(dir, opencode, {
      requireMidRunPin: true,
    });
    const report = await diagnose({ configPath });
    const check = report.checks.find((entry) => entry.name === "driver:opencode");

    expect(check?.status).toBe("warn");
    expect(check?.detail).toContain("WARN: OpenCode 2.x ACP");
    expect(check?.detail).toContain("pre-flight verbal PIN");
    expect(report.ok).toBe(true);
  });

  it.each([true, false])(
    "fails closed when an OpenCode config still uses pauseOnWriteInConfirmMode: %s",
    async (legacyValue) => {
      const dir = tempDir();
      const opencode = fileURLToPath(
        new URL("../../drivers/test/fixtures/opencode-acp-mock.mjs", import.meta.url)
      );
      const configPath = writeOpenCodeConfig(dir, opencode, {
        pauseOnWriteInConfirmMode: legacyValue,
      });
      const report = await diagnose({ configPath });
      const check = report.checks.find((entry) => entry.name === "driver:opencode");

      expect(report.ok).toBe(false);
      expect(check?.status).toBe("fail");
      expect(check?.detail).toContain("pauseOnWriteInConfirmMode");
      expect(check?.detail).toContain("rename it to requireMidRunPin");
    }
  );

  it("fails when explicit OpenCode version/transport conflicts with the binary", async () => {
    const dir = tempDir();
    const opencode = fileURLToPath(
      new URL("../../drivers/test/fixtures/opencode-acp-mock.mjs", import.meta.url)
    );
    const configPath = writeOpenCodeConfig(dir, opencode, { version: "1" });
    const report = await diagnose({ configPath });
    const check = report.checks.find((entry) => entry.name === "driver:opencode");

    expect(check?.status).toBe("fail");
    expect(check?.detail).toContain("OPENCODE_VERSION_MISMATCH");
    expect(check?.detail).toContain("2.0.14");
  });

  it("warns when the detected OpenCode version is below its floor", async () => {
    const dir = tempDir();
    const opencode = makeExecutable(
      join(dir, "opencode-old.mjs"),
      '#!/usr/bin/env node\nif (process.argv.includes("--version")) { console.log("1.18.30"); process.exit(0); }\nprocess.exit(1);\n'
    );
    const configPath = writeOpenCodeConfig(dir, opencode);
    const report = await diagnose({ configPath });
    const check = report.checks.find((entry) => entry.name === "driver:opencode");

    expect(check?.status).toBe("warn");
    expect(check?.detail).toContain("OPENCODE_VERSION_UNSUPPORTED");
    expect(check?.detail).toContain("1.18.30");
  });

  it("does not probe a disabled OpenCode agent", async () => {
    const dir = tempDir();
    const configPath = writeOpenCodeConfig(dir, "/missing/opencode-binary");
    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      agents: Record<string, { enabled: boolean }>;
      defaults: Record<string, unknown>;
    };
    config.agents["opencode"]!.enabled = false;
    config.agents["backend"] = {
      driver: "generic-cli",
      displayName: "Backend",
      aliases: ["backend"],
      enabled: true,
      securityMode: "read-only",
      driverConfig: { command: process.execPath, argsTemplate: ["{{prompt}}"] },
    } as (typeof config.agents)[string];
    config.defaults["agentId"] = "backend";
    writeFileSync(configPath, JSON.stringify(config));

    const report = await diagnose({ configPath });
    expect(report.checks.some((check) => check.name === "driver:opencode")).toBe(false);
    expect(report.checks.find((check) => check.name === "driver:backend")?.status).toBe("pass");
  });

  it("passes against an init-generated config without touching HOME", async () => {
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
      storage: { dbPath: string };
    };
    expect(initConfig.storage.dbPath).toBe(join(dir, "bridge.db"));
    expect(initConfig.storage.dbPath).not.toContain("~");

    const report = await diagnose({ configPath });
    expect(report.ok).toBe(true);
    expect(report.checks.find((check) => check.name === "sqlite")?.detail).toContain(
      "does not exist yet"
    );
    expect(existsSync(join(dir, "bridge.db"))).toBe(false);
  });

  it("does not recover live jobs or create a missing database", async () => {
    const dir = tempDir();
    const configPath = writeCliConfig(dir);
    const dbPath = join(dir, "bridge.db");

    const now = new Date().toISOString();
    const liveJob: JobRecord = {
      id: "live-job",
      userId: "amzn1.ask.account.test",
      agentId: "claude",
      workspaceId: null,
      externalSessionId: null,
      prompt: "still running",
      securityMode: "read-only",
      status: "running",
      progressSummary: null,
      lastToolName: null,
      toolCallCount: 0,
      rawResult: null,
      spokenResult: null,
      errorCode: null,
      errorMessage: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    const writer = new SqliteStore(dbPath);
    writer.insertJob(liveJob);
    writer.close();

    const report = await diagnose({ configPath });
    expect(report.ok).toBe(true);

    const reader = new SqliteStore(dbPath, { recoverInterrupted: false });
    expect(reader.getJob("live-job")?.status).toBe("running");
    reader.close();

    const missingDir = tempDir();
    const missingConfig = writeCliConfig(missingDir);
    const missingDb = join(missingDir, "bridge.db");
    expect(existsSync(missingDb)).toBe(false);
    expect((await diagnose({ configPath: missingConfig })).ok).toBe(true);
    expect(existsSync(missingDb)).toBe(false);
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
    expect(
      report.checks.find((check) => check.name === "security:confirm-write")?.detail
    ).toContain("set-pin");
  });

  it("passes confirm-write when a verbal PIN is configured", async () => {
    const dir = tempDir();
    const configPath = writeCliConfig(dir, {
      securityMode: "confirm-write",
      pin: "1234",
    });
    const report = await diagnose({ configPath });
    const check = report.checks.find((entry) => entry.name === "security:confirm-write");
    expect(check?.status).toBe("pass");
    expect(check?.detail).toContain("verbal PIN configured");
    expect(report.ok).toBe(true);
  });

  it("reports the detected Hermes binary, version and transport", async () => {
    const dir = tempDir();
    const hermes = fileURLToPath(
      new URL("../../drivers/test/fixtures/hermes-mock.mjs", import.meta.url)
    );
    const configPath = writeCliConfig(dir, {
      driver: "hermes",
      driverConfig: {
        hermesBinary: hermes,
        transport: "acp",
        acpInitTimeoutMs: 3000,
      },
    });
    const report = await diagnose({ configPath });
    const check = report.checks.find((entry) => entry.name === "driver:claude");
    expect(check?.status).toBe("pass");
    expect(check?.detail).toContain("binary=");
    expect(check?.detail).toContain("version=0.24.1");
    expect(check?.detail).toContain("transport=acp");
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

describe("any-agent-alexa start", () => {
  it("starts both listeners and cleans up through the started hook", async () => {
    const dir = tempDir();
    const serverPort = await freePort();
    let localPort = await freePort();
    while (localPort === serverPort) {
      localPort = await freePort();
    }
    const configPath = writeCliConfig(dir, { serverPort, localPort });
    let started = false;

    const code = await runStart({
      configPath,
      manageSignals: false,
      logger: false,
      log: () => undefined,
      onStarted: async ({ runtime, servers }) => {
        started = true;
        try {
          expect(servers.publicApp.server.listening).toBe(true);
          expect(servers.localApp.server.listening).toBe(true);
          expect(servers.publicApp.server.address()).not.toBeNull();
        } finally {
          await runtime.jobManager.shutdown();
          await servers.close();
          runtime.store.close();
        }
      },
    });

    expect(code).toBe(0);
    expect(started).toBe(true);
  });

  it("returns 1 for a missing config", async () => {
    const dir = tempDir();
    expect(
      await runStart({
        configPath: join(dir, "missing.json"),
        manageSignals: false,
        logger: false,
        log: () => undefined,
      })
    ).toBe(1);
  });
});
