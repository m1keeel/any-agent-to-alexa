import { execFile } from "node:child_process";

export interface ParsedOpenCodeVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
  raw: string;
}

export interface VersionCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  errorMessage?: string;
}

export type VersionCommandRunner = (
  binary: string,
  args: string[],
  options: { timeoutMs: number }
) => Promise<VersionCommandResult>;

export type VersionDetectionResult =
  | {
      ok: true;
      version: string;
      major: number;
      parsed: ParsedOpenCodeVersion;
    }
  | {
      ok: false;
      code: "OPENCODE_BINARY_NOT_FOUND" | "OPENCODE_VERSION_UNKNOWN";
      reason: string;
    };

export interface DetectVersionOptions {
  timeoutMs?: number;
  /** Injectable process runner for tests. Never invoked with a shell. */
  runner?: VersionCommandRunner;
}

/** Supported floors mirrored from Orca's launch registry. */
export const OPENCODE_VERSION_FLOORS = {
  1: "1.18.31",
  2: "2.0.14",
} as const;

const FLOOR_1: ParsedOpenCodeVersion = {
  major: 1,
  minor: 18,
  patch: 31,
  prerelease: null,
  raw: OPENCODE_VERSION_FLOORS[1],
};
const FLOOR_2: ParsedOpenCodeVersion = {
  major: 2,
  minor: 0,
  patch: 14,
  prerelease: null,
  raw: OPENCODE_VERSION_FLOORS[2],
};

const SEMVER_PATTERN =
  /(?:^|\s)v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?(?=\s|$)/m;

/** Parses the first semver token printed by `opencode --version`. */
export function parseOpenCodeVersion(output: string): ParsedOpenCodeVersion | null {
  const match = SEMVER_PATTERN.exec(output.trim());
  if (match === null) {
    return null;
  }
  const major = Number.parseInt(match[1] ?? "", 10);
  const minor = Number.parseInt(match[2] ?? "", 10);
  const patch = Number.parseInt(match[3] ?? "", 10);
  if (![major, minor, patch].every((value) => Number.isInteger(value) && value >= 0)) {
    return null;
  }
  const prerelease = match[4] ?? null;
  return {
    major,
    minor,
    patch,
    prerelease,
    raw: `${major}.${minor}.${patch}${prerelease === null ? "" : `-${prerelease}`}`,
  };
}

function comparePrerelease(a: string | null, b: string | null): number {
  if (a === null && b === null) {
    return 0;
  }
  // A release has higher precedence than a prerelease of the same version.
  if (a === null) {
    return 1;
  }
  if (b === null) {
    return -1;
  }
  const left = a.split(".");
  const right = b.split(".");
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = left[index];
    const rightPart = right[index];
    if (leftPart === undefined) {
      return -1;
    }
    if (rightPart === undefined) {
      return 1;
    }
    if (leftPart === rightPart) {
      continue;
    }
    const leftNumber = /^\d+$/.test(leftPart) ? Number.parseInt(leftPart, 10) : null;
    const rightNumber = /^\d+$/.test(rightPart) ? Number.parseInt(rightPart, 10) : null;
    if (leftNumber !== null && rightNumber !== null) {
      return leftNumber - rightNumber;
    }
    // Numeric identifiers always have lower precedence than alphanumeric ones.
    if (leftNumber !== null) {
      return -1;
    }
    if (rightNumber !== null) {
      return 1;
    }
    return leftPart < rightPart ? -1 : 1;
  }
  return 0;
}

/** Local semver comparison (no external dependency). */
export function compareVersions(
  a: ParsedOpenCodeVersion,
  b: ParsedOpenCodeVersion
): number {
  if (a.major !== b.major) {
    return a.major - b.major;
  }
  if (a.minor !== b.minor) {
    return a.minor - b.minor;
  }
  if (a.patch !== b.patch) {
    return a.patch - b.patch;
  }
  return comparePrerelease(a.prerelease, b.prerelease);
}

/** True for 1.x >= 1.18.31 or 2.x >= 2.0.14. Other majors are unsupported. */
export function isSupportedOpenCodeVersion(version: ParsedOpenCodeVersion): boolean {
  if (version.major === 1) {
    return compareVersions(version, FLOOR_1) >= 0;
  }
  if (version.major === 2) {
    return compareVersions(version, FLOOR_2) >= 0;
  }
  return false;
}

const defaultRunner: VersionCommandRunner = (binary, args, options) =>
  new Promise<VersionCommandResult>((resolve) => {
    execFile(
      binary,
      args,
      {
        timeout: options.timeoutMs,
        killSignal: "SIGKILL",
        shell: false,
        windowsHide: true,
        maxBuffer: 64 * 1024,
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ stdout, stderr, exitCode: 0 });
          return;
        }
        const errno = error as NodeJS.ErrnoException & { killed?: boolean };
        resolve({
          stdout,
          stderr,
          exitCode: typeof errno.code === "number" ? errno.code : null,
          errorMessage: errno.killed === true ? `Timed out after ${options.timeoutMs} ms` : error.message,
        });
      }
    );
  });

/**
 * Runs `<binary> --version` without a shell and parses the semver output.
 * Missing binaries and unparsable output are reported as structured failures;
 * this function never throws.
 */
export async function detectOpenCodeVersion(
  binary: string,
  options: DetectVersionOptions = {}
): Promise<VersionDetectionResult> {
  const runner = options.runner ?? defaultRunner;
  const timeoutMs = options.timeoutMs ?? 3000;

  let result: VersionCommandResult;
  try {
    result = await runner(binary, ["--version"], { timeoutMs });
  } catch (error) {
    return {
      ok: false,
      code: "OPENCODE_BINARY_NOT_FOUND",
      reason: `Cannot execute "${binary} --version": ${(error as Error).message}`,
    };
  }

  if (result.exitCode !== 0) {
    const detail = (result.stderr.trim() || result.errorMessage || "").slice(-500);
    const missing = /ENOENT|not found|no such file|No such file/i.test(
      `${result.errorMessage ?? ""} ${detail}`
    );
    return {
      ok: false,
      code: missing ? "OPENCODE_BINARY_NOT_FOUND" : "OPENCODE_VERSION_UNKNOWN",
      reason: missing
        ? `OpenCode binary "${binary}" was not found. Configure driverConfig.opencodeBinary or install OpenCode.`
        : `"${binary} --version" exited ${String(result.exitCode)}${detail === "" ? "" : `: ${detail}`}`,
    };
  }

  const output = result.stdout.trim() === "" ? result.stderr : result.stdout;
  const parsed = parseOpenCodeVersion(output);
  if (parsed === null) {
    return {
      ok: false,
      code: "OPENCODE_VERSION_UNKNOWN",
      reason: `Could not parse a semver version from "${binary} --version": ${output.trim().slice(0, 200) || "(empty output)"}`,
    };
  }

  return {
    ok: true,
    version: parsed.raw,
    major: parsed.major,
    parsed,
  };
}
