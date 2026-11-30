import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { DriverError } from "@any-agent-alexa/core";
import { buildSpawnEnv, isExecutableAvailable } from "../shared/index.js";

export interface HermesVersion {
  major: number;
  minor: number;
  patch: number;
}

/** Minimum Hermes version that exposes the `hermes acp` subcommand. */
export const HERMES_MINIMUM_VERSION: HermesVersion = {
  major: 0,
  minor: 23,
  patch: 0,
};

export interface HermesVersionDetectionResult {
  ok: boolean;
  code?: "HERMES_BINARY_NOT_FOUND" | "HERMES_VERSION_UNSUPPORTED" | "HERMES_VERSION_DETECTION_FAILED";
  message?: string;
  version?: string;
  parsed?: HermesVersion;
}

export interface DetectHermesVersionOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export function parseHermesVersion(output: string): HermesVersion | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(output);
  if (match === null) {
    return null;
  }
  const major = Number.parseInt(match[1] ?? "", 10);
  const minor = Number.parseInt(match[2] ?? "", 10);
  const patch = Number.parseInt(match[3] ?? "", 10);
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) {
    return null;
  }
  return { major, minor, patch };
}

export function compareHermesVersions(a: HermesVersion, b: HermesVersion): number {
  if (a.major !== b.major) {
    return a.major - b.major;
  }
  if (a.minor !== b.minor) {
    return a.minor - b.minor;
  }
  return a.patch - b.patch;
}

export function isSupportedHermesVersion(version: HermesVersion): boolean {
  return compareHermesVersions(version, HERMES_MINIMUM_VERSION) >= 0;
}

/**
 * Resolves the Hermes executable. Orca's launch spec additionally searches
 * `~/.local/bin/hermes` and `$HERMES_HOME/bin/hermes` beyond PATH.
 */
export function resolveHermesBinary(
  configuredBinary: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir()
): string {
  // Honor a caller-provided PATH while keeping other inherited variables.
  const lookupEnv: NodeJS.ProcessEnv =
    Object.keys(env).length === 0 ? process.env : { ...process.env, ...env };
  if (isExecutableAvailable(configuredBinary, lookupEnv)) {
    return configuredBinary;
  }
  const hermesHome = env["HERMES_HOME"] ?? join(homeDir, ".hermes");
  const candidates = [
    join(homeDir, ".local", "bin", "hermes"),
    join(hermesHome, "bin", "hermes"),
  ];
  for (const candidate of candidates) {
    if (isExecutableAvailable(candidate, lookupEnv)) {
      return candidate;
    }
  }
  return configuredBinary;
}

/**
 * Detects the Hermes version with `<binary> acp --version`. Bare
 * `hermes --version` is forbidden because Hermes may check for updates over
 * the network first.
 */
export async function detectHermesVersion(
  binary: string,
  options: DetectHermesVersionOptions = {}
): Promise<HermesVersionDetectionResult> {
  const spawnEnv = buildSpawnEnv(options.env);
  if (!isExecutableAvailable(binary, spawnEnv)) {
    return {
      ok: false,
      code: "HERMES_BINARY_NOT_FOUND",
      message: `Hermes binary not found or not executable: ${binary}`,
    };
  }

  const timeoutMs = options.timeoutMs ?? 3000;
  return await new Promise<HermesVersionDetectionResult>((resolveResult) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    let child;
    try {
      child = spawn(binary, ["acp", "--version"], {
        shell: false,
        env: spawnEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      resolveResult({
        ok: false,
        code: "HERMES_BINARY_NOT_FOUND",
        message: (error as Error).message,
      });
      return;
    }

    const finish = (result: HermesVersionDetectionResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolveResult(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({
        ok: false,
        code: "HERMES_VERSION_DETECTION_FAILED",
        message: `hermes acp --version timed out after ${timeoutMs} ms`,
      });
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      finish({
        ok: false,
        code: "HERMES_BINARY_NOT_FOUND",
        message: (error as Error).message,
      });
    });
    child.on("close", (code) => {
      if (code !== 0) {
        finish({
          ok: false,
          code: "HERMES_VERSION_DETECTION_FAILED",
          message: stderr.trim() || `hermes acp --version exited with code ${String(code)}`,
        });
        return;
      }
      const parsed = parseHermesVersion(`${stdout}\n${stderr}`);
      if (parsed === null) {
        finish({
          ok: false,
          code: "HERMES_VERSION_DETECTION_FAILED",
          message: "Could not parse the Hermes version from hermes acp --version",
        });
        return;
      }
      const version = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
      if (!isSupportedHermesVersion(parsed)) {
        finish({
          ok: false,
          code: "HERMES_VERSION_UNSUPPORTED",
          version,
          parsed,
          message: `Hermes ${version} is below the required ${HERMES_MINIMUM_VERSION.major}.${HERMES_MINIMUM_VERSION.minor}.${HERMES_MINIMUM_VERSION.patch}`,
        });
        return;
      }
      finish({ ok: true, version, parsed });
    });
  });
}

/** Throws a typed `DriverError` when version detection fails. */
export async function assertHermesVersion(
  binary: string,
  options: DetectHermesVersionOptions = {}
): Promise<{ version: string; parsed: HermesVersion }> {
  const result = await detectHermesVersion(binary, options);
  if (!result.ok) {
    throw new DriverError(
      result.code ?? "HERMES_VERSION_DETECTION_FAILED",
      result.message ?? "Hermes version detection failed"
    );
  }
  return { version: result.version ?? "0.23.0", parsed: result.parsed ?? HERMES_MINIMUM_VERSION };
}
