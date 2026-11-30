import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram, main } from "../src/index.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aaa-cli-index-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeConfig(dir: string): string {
  const path = join(dir, "config.json");
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      server: { host: "127.0.0.1", port: 3456 },
      localApi: { enabled: true, host: "127.0.0.1", port: 3457 },
      alexa: {
        applicationId: "amzn1.ask.skill.test",
        allowedUserIds: ["amzn1.ask.account.test"],
        defaultLocale: "en-US",
      },
      storage: { dbPath: join(dir, "bridge.db") },
      defaults: { agentId: "claude", securityMode: "read-only" },
      agents: {
        claude: {
          driver: "generic-cli",
          displayName: "Claude",
          aliases: [],
          enabled: true,
          driverConfig: { command: process.execPath, argsTemplate: ["{{prompt}}"] },
        },
      },
      workspaces: {},
    })
  );
  return path;
}

describe("CLI program", () => {
  it("exposes init, start and doctor commands with their flags", () => {
    const program = buildProgram();
    expect(program.commands.map((command) => command.name())).toEqual([
      "init",
      "start",
      "doctor",
      "set-pin",
    ]);

    const init = program.commands.find((command) => command.name() === "init");
    expect(init?.options.map((option) => option.long)).toEqual(
      expect.arrayContaining([
        "--config",
        "--non-interactive",
        "--agent",
        "--locale",
        "--app-id",
        "--user-id",
        "--workspace",
        "--force",
        "--pin",
      ])
    );

    const start = program.commands.find((command) => command.name() === "start");
    expect(start?.options.map((option) => option.long)).toEqual(
      expect.arrayContaining(["--config", "--port", "--local-port"])
    );

    const doctor = program.commands.find((command) => command.name() === "doctor");
    expect(doctor?.options.map((option) => option.long)).toEqual(
      expect.arrayContaining(["--config", "--json"])
    );
  });

  it("dispatches doctor through main and reports the exit code", async () => {
    const dir = tempDir();
    const configPath = writeConfig(dir);
    const logs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      logs.push(String(line));
    });
    const previousExitCode = process.exitCode;

    try {
      const code = await main([
        "node",
        "any-agent-alexa",
        "doctor",
        "--config",
        configPath,
        "--json",
      ]);
      expect(code).toBe(0);
      expect(process.exitCode).toBe(0);
      const report = JSON.parse(logs.join("\n")) as { ok: boolean };
      expect(report.ok).toBe(true);
    } finally {
      process.exitCode = previousExitCode;
      logSpy.mockRestore();
    }
  });

  it("returns 1 through main for an invalid config", async () => {
    const dir = tempDir();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const previousExitCode = process.exitCode;
    try {
      const code = await main([
        "node",
        "any-agent-alexa",
        "doctor",
        "--config",
        join(dir, "missing.json"),
        "--json",
      ]);
      expect(code).toBe(1);
    } finally {
      process.exitCode = previousExitCode;
      logSpy.mockRestore();
    }
  });
});
