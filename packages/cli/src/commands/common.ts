import { resolve } from "node:path";
import {
  ConfigError,
  resolveConfigPath,
  type BridgeConfig,
} from "@any-agent-alexa/core";
import type { CliIo, CommandResult } from "../ui/output.js";
export type { CommandResult } from "../ui/output.js";
import {
  defaultCliIo,
  exitCodeForStatus,
  RESTART_REMINDER,
  writeError,
  writeJsonResult,
  writePlan,
} from "../ui/output.js";
import type { PromptAdapter } from "../ui/clack.js";
import { createClackPromptAdapter } from "../ui/clack.js";
import { isInteractive } from "../ui/output.js";
import { ConfigStore } from "../config/store.js";
import { resolveSetupStatePath } from "../config/setup-state.js";
import {
  applyTransaction,
  buildTransactionPlan,
  type TransactionInput,
  type TransactionPlan,
} from "../config/transaction.js";

export interface GlobalCliOptions {
  config?: string;
  dryRun?: boolean;
  json?: boolean;
  yes?: boolean;
  accessible?: boolean;
}

export interface CliPaths {
  configPath: string;
  configDir: string;
  setupStatePath: string;
  skillPackagePath: string;
}

export interface CommandContext {
  options: GlobalCliOptions;
  io: CliIo;
  paths: CliPaths;
  store: ConfigStore;
  prompt: PromptAdapter | null;
  interactive: boolean;
}

export interface CommandOptions extends GlobalCliOptions {
  /** Programmatic/test alias for the global `--config` option. */
  configPath?: string;
  io?: CliIo;
  prompt?: PromptAdapter | null;
  interactive?: boolean;
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
  stderr?: NodeJS.WriteStream;
}

export function resolveCliPaths(configPath?: string): CliPaths {
  const absolute = resolve(resolveConfigPath(configPath));
  return {
    configPath: absolute,
    configDir: resolve(absolute, ".."),
    setupStatePath: resolveSetupStatePath(absolute),
    skillPackagePath: resolve(resolve(absolute, ".."), "skill-package"),
  };
}

export function createCommandContext(options: CommandOptions): CommandContext {
  const paths = resolveCliPaths(options.config ?? options.configPath);
  const interactive =
    options.interactive ??
    isInteractive({
      ...(options.yes !== undefined ? { yes: options.yes } : {}),
      ...(options.dryRun !== undefined ? { dryRun: options.dryRun } : {}),
      ...(options.json !== undefined ? { json: options.json } : {}),
      ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
      ...(options.stdout !== undefined ? { stdout: options.stdout } : {}),
      ...(options.stderr !== undefined ? { stderr: options.stderr } : {}),
    });
  let prompt: PromptAdapter | null;
  if (options.prompt !== undefined) {
    prompt = options.prompt;
  } else if (interactive) {
    prompt = createClackPromptAdapter({
      accessible: options.accessible === true,
      ...(options.stdin !== undefined ? { input: options.stdin } : {}),
      ...(options.stderr !== undefined ? { output: options.stderr } : {}),
    });
  } else {
    prompt = null;
  }
  return {
    options,
    io: options.io ?? defaultCliIo,
    paths,
    store: new ConfigStore({ configPath: paths.configPath }),
    prompt,
    interactive,
  };
}

export function hasGlobalFlags(options: CommandOptions): boolean {
  return options.yes === true || options.dryRun === true || options.json === true;
}

export function errorResult(
  paths: CliPaths,
  code: string,
  message: string,
  extras: Partial<CommandResult> = {}
): CommandResult {
  return {
    status: "error",
    actions: [],
    changed: false,
    configPath: paths.configPath,
    error: { code, message },
    ...extras,
  };
}

export function errorFromUnknown(
  paths: CliPaths,
  error: unknown
): CommandResult {
  if (error instanceof ConfigError) {
    return errorResult(paths, error.code, error.message);
  }
  return errorResult(paths, "INTERNAL_ERROR", (error as Error).message);
}

export function emitResult(
  io: CliIo,
  result: CommandResult,
  options: { json?: boolean; humanLines?: readonly string[]; nonInteractive?: boolean }
): number {
  const asJson = options.json === true;
  if (asJson) {
    writeJsonResult(io, result);
  } else if (result.status === "error") {
    writeError(io, result);
    if (result.nextSteps !== undefined) {
      writePlan(io, result.nextSteps);
    }
  } else {
    for (const line of options.humanLines ?? []) {
      io.out(line);
    }
    for (const line of result.nextSteps ?? []) {
      io.out(line);
    }
  }
  return exitCodeForStatus(result.status, {
    nonInteractive: options.nonInteractive ?? true,
  });
}

export function emitPlan(
  io: CliIo,
  lines: readonly string[],
  options: { json?: boolean }
): void {
  if (options.json !== true) {
    writePlan(io, lines);
  }
}

export function restartNextSteps(extra: readonly string[] = []): string[] {
  return [...extra, RESTART_REMINDER];
}

export async function confirmPlan(
  prompt: PromptAdapter,
  lines: readonly string[],
  question = "Apply these changes?"
): Promise<boolean | null> {
  prompt.note(lines.join("\n"), "Plan");
  return await prompt.confirm({ message: question, initialValue: false });
}

export interface MutationRunOptions {
  ctx: CommandContext;
  candidateRaw: Record<string, unknown>;
  transaction: TransactionInput;
  planLines: readonly string[];
  humanLines?: readonly string[];
  nextSteps?: readonly string[];
  requireConfirmation?: boolean;
  successStatus?: "updated" | "ready";
  skillPackagePath?: string;
}

export async function runMutation(
  options: MutationRunOptions
): Promise<number> {
  const { ctx } = options;
  let candidate: BridgeConfig;
  try {
    candidate = ctx.store.validate(options.candidateRaw);
  } catch (error) {
    return emitResult(
      ctx.io,
      errorFromUnknown(ctx.paths, error),
      { json: ctx.options.json === true, nonInteractive: !ctx.interactive }
    );
  }
  void candidate;

  const plan = buildTransactionPlan(options.transaction);
  const planLines = [
    ...options.planLines,
    ...plan.actions.map((action) => actionLabel(action.kind, action.path)),
  ];
  const needsConfirmation =
    options.requireConfirmation === true && ctx.options.yes !== true;
  const willPrompt =
    needsConfirmation &&
    ctx.options.dryRun !== true &&
    ctx.interactive &&
    ctx.prompt !== null;
  if (!willPrompt) {
    emitPlan(ctx.io, planLines, { json: ctx.options.json === true });
  }

  if (ctx.options.dryRun === true) {
    return emitResult(
      ctx.io,
      {
        status: "planned",
        actions: plan.actions,
        changed: plan.actions.length > 0,
        configPath: ctx.paths.configPath,
        ...(options.skillPackagePath !== undefined
          ? { skillPackagePath: options.skillPackagePath }
          : {}),
      },
      { json: ctx.options.json === true, nonInteractive: !ctx.interactive }
    );
  }

  if (needsConfirmation) {
    if (!ctx.interactive || ctx.prompt === null) {
      return emitResult(
        ctx.io,
        {
          status: "needs_confirmation",
          actions: plan.actions,
          changed: plan.actions.length > 0,
          configPath: ctx.paths.configPath,
          ...(options.skillPackagePath !== undefined
            ? { skillPackagePath: options.skillPackagePath }
            : {}),
          nextSteps: ["Re-run with --yes to apply this plan."],
        },
        { json: ctx.options.json === true, nonInteractive: true }
      );
    }
    const approved = await confirmPlan(ctx.prompt, planLines);
    if (approved === null || approved === false) {
      return emitResult(
        ctx.io,
        {
          status: "cancelled",
          actions: plan.actions,
          changed: false,
          configPath: ctx.paths.configPath,
          ...(options.skillPackagePath !== undefined
            ? { skillPackagePath: options.skillPackagePath }
            : {}),
        },
        { json: ctx.options.json === true, humanLines: ["Cancelled. No changes were made."] }
      );
    }
  }

  try {
    const applied = applyTransaction(plan);
    return emitResult(
      ctx.io,
      {
        status: options.successStatus ?? "updated",
        actions: applied.actions,
        changed: applied.changed,
        configPath: ctx.paths.configPath,
        ...(options.skillPackagePath !== undefined
          ? { skillPackagePath: options.skillPackagePath }
          : {}),
        ...(applied.backupPaths.length > 0 ? { backupPaths: applied.backupPaths } : {}),
        ...(options.nextSteps !== undefined
          ? { nextSteps: [...options.nextSteps] }
          : {}),
      },
      {
        json: ctx.options.json === true,
        humanLines: options.humanLines ?? [],
        nonInteractive: !ctx.interactive,
      }
    );
  } catch (error) {
    return emitResult(
      ctx.io,
      errorFromUnknown(ctx.paths, error),
      { json: ctx.options.json === true, nonInteractive: !ctx.interactive }
    );
  }
}

function actionLabel(kind: string, path: string): string {
  switch (kind) {
    case "create_directory":
      return `- Create directory: ${path}`;
    case "write_config":
      return `- Write config: ${path}`;
    case "write_skill_package":
      return `- Write skill package: ${path}`;
    case "write_setup_state":
      return `- Write setup state: ${path}`;
    case "delete_setup_state":
      return `- Remove setup state: ${path}`;
    default:
      return `- ${kind}: ${path}`;
  }
}

export function loadConfigForCommand(
  ctx: CommandContext
): { raw: Record<string, unknown>; config: BridgeConfig } | CommandResult {
  try {
    const { loaded, config } = ctx.store.loadValidated();
    return { raw: loaded.raw, config };
  } catch (error) {
    return errorFromUnknown(ctx.paths, error);
  }
}

export function isCommandResult(
  value: { raw: Record<string, unknown>; config: BridgeConfig } | CommandResult
): value is CommandResult {
  return "status" in value;
}

export function savePlanForCandidate(
  ctx: CommandContext,
  candidateRaw: Record<string, unknown>,
  input: Omit<TransactionInput, "configPath"> & { configBeforeSha256?: string }
): TransactionPlan {
  const configText = ctx.store.serialize(candidateRaw);
  return buildTransactionPlan({
    configPath: ctx.paths.configPath,
    configText,
    ...input,
  });
}

export const CLI_IO = defaultCliIo;
