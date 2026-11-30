#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Command } from "commander";
import { runInit } from "./commands/init.js";
import { runStart } from "./commands/start.js";
import { runDoctor } from "./commands/doctor.js";
import { runSetPin } from "./commands/set-pin.js";

export const CLI_VERSION = "0.1.0";

interface InitCliOptions {
  config?: string;
  nonInteractive?: boolean;
  agent?: string;
  locale?: string;
  appId?: string;
  userId?: string;
  workspace?: string;
  force?: boolean;
  pin?: string;
}

interface StartCliOptions {
  config?: string;
  port?: string;
  localPort?: string;
}

interface DoctorCliOptions {
  config?: string;
  json?: boolean;
}

interface SetPinCliOptions {
  config?: string;
  pin?: string;
  clear?: boolean;
}

function parseIntOption(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

export function buildProgram(): Command {
  const program = new Command();
  program
    .name("any-agent-alexa")
    .description("Self-hosted bridge that connects AI agents to Amazon Alexa")
    .version(CLI_VERSION);

  program
    .command("init")
    .description("Create a fail-closed config and copy the Alexa skill package")
    .option("--config <path>", "config file path")
    .option("--non-interactive", "do not prompt; requires --app-id and --user-id")
    .option("--agent <driver>", "default agent driver", "claude-code")
    .option("--locale <locale>", "default locale", "es-ES")
    .option("--app-id <id>", "Alexa Skill applicationId")
    .option("--user-id <id>", "allowed Alexa userId")
    .option("--workspace <path>", "default workspace path")
    .option("--force", "overwrite an existing config")
    .option("--pin <digits>", "4-8 digit verbal PIN for confirm-write agents")
    .action(async (options: InitCliOptions) => {
      process.exitCode = await runInit({
        ...(options.config !== undefined ? { configPath: options.config } : {}),
        nonInteractive: options.nonInteractive === true,
        ...(options.agent !== undefined ? { agent: options.agent } : {}),
        ...(options.locale !== undefined ? { locale: options.locale } : {}),
        ...(options.appId !== undefined ? { appId: options.appId } : {}),
        ...(options.userId !== undefined ? { userId: options.userId } : {}),
        ...(options.workspace !== undefined ? { workspace: options.workspace } : {}),
        ...(options.pin !== undefined ? { pin: options.pin } : {}),
        force: options.force === true,
      });
    });

  program
    .command("start")
    .description("Start the Alexa webhook and loopback admin API")
    .option("--config <path>", "config file path")
    .option("--port <n>", "public webhook port")
    .option("--local-port <n>", "local admin API port")
    .action(async (options: StartCliOptions) => {
      const port = parseIntOption(options.port);
      const localPort = parseIntOption(options.localPort);
      process.exitCode = await runStart({
        ...(options.config !== undefined ? { configPath: options.config } : {}),
        ...(port !== undefined ? { port } : {}),
        ...(localPort !== undefined ? { localPort } : {}),
      });
    });

  program
    .command("doctor")
    .description("Check runtime, config, security, database and drivers")
    .option("--config <path>", "config file path")
    .option("--json", "print a JSON report")
    .action(async (options: DoctorCliOptions) => {
      process.exitCode = await runDoctor({
        ...(options.config !== undefined ? { configPath: options.config } : {}),
        json: options.json === true,
      });
    });

  program
    .command("set-pin")
    .description("Set or clear the verbal PIN used by confirm-write agents")
    .option("-c, --config <path>", "config file path")
    .option("--pin <digits>", "4-8 digit PIN (non-interactive setup)")
    .option("--clear", "remove pinHash and pinSalt from the config")
    .action(async (options: SetPinCliOptions) => {
      process.exitCode = await runSetPin({
        ...(options.config !== undefined ? { configPath: options.config } : {}),
        ...(options.pin !== undefined ? { pin: options.pin } : {}),
        clear: options.clear === true,
      });
    });

  return program;
}

export async function main(argv: readonly string[] = process.argv): Promise<number> {
  const program = buildProgram();
  await program.parseAsync([...argv], { from: "node" });
  return typeof process.exitCode === "number" ? process.exitCode : 0;
}

function invokedDirectly(): boolean {
  const scriptPath = process.argv[1];
  if (scriptPath === undefined) {
    return false;
  }
  try {
    return import.meta.url === pathToFileURL(realpathSync(scriptPath)).href;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  void main().catch((error: unknown) => {
    console.error((error as Error).message);
    process.exitCode = 1;
  });
}

export { runInit } from "./commands/init.js";
export { runStart } from "./commands/start.js";
export { runDoctor, diagnose } from "./commands/doctor.js";
export { runSetPin, type SetPinOptions } from "./commands/set-pin.js";
