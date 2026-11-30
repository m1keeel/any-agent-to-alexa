import {
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hashPin, PIN_FORMAT_REGEX, parseConfig, resolveConfigPath } from "@any-agent-alexa/core";

export interface SetPinOptions {
  configPath?: string;
  pin?: string;
  clear?: boolean;
  /** Test/embedding hook; defaults to console.log. */
  log?: (line: string) => void;
  /** Injectable interactive prompt for tests. */
  prompt?: (label: string) => Promise<string>;
}

function readHiddenLine(label: string): Promise<string> {
  const stdin = process.stdin;
  const stdout = process.stdout;
  stdout.write(`${label}: `);

  if (typeof stdin.setRawMode !== "function") {
    return new Promise((resolve) => {
      let value = "";
      const onData = (chunk: Buffer | string): void => {
        value += chunk.toString();
        if (value.includes("\n")) {
          stdin.off("data", onData);
          stdin.pause();
          stdout.write("\n");
          resolve(value.trim());
        }
      };
      stdin.resume();
      stdin.setEncoding("utf8");
      stdin.on("data", onData);
    });
  }

  return new Promise((resolve) => {
    const wasRaw = stdin.isRaw === true;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let value = "";

    const finish = (): void => {
      stdin.off("data", onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
      stdout.write("\n");
      resolve(value.trim());
    };

    const onData = (chunk: string): void => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") {
          finish();
          return;
        }
        if (char === "\u0003") {
          stdin.setRawMode(wasRaw);
          stdin.pause();
          stdout.write("\n");
          process.exitCode = 1;
          resolve("");
          return;
        }
        if (char === "\u007f" || char === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        value += char;
      }
    };
    stdin.on("data", onData);
  });
}

function writeConfigAtomic(configPath: string, contents: string): void {
  const tempPath = `${configPath}.tmp-${String(process.pid)}`;
  try {
    writeFileSync(tempPath, contents, { mode: 0o600 });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, configPath);
    chmodSync(configPath, 0o600);
  } catch (error) {
    try {
      if (existsSync(tempPath)) {
        unlinkSync(tempPath);
      }
    } catch {
      // Best effort cleanup.
    }
    throw error;
  }
}

/**
 * `any-agent-alexa set-pin`: stores only a salted scrypt hash and salt in
 * config.json (`0600`). The verbal PIN itself is never persisted.
 */
export async function runSetPin(options: SetPinOptions = {}): Promise<number> {
  const log = options.log ?? ((line: string) => console.log(line));
  const configPath = resolveConfigPath(options.configPath);

  if (!existsSync(configPath)) {
    log(`Config file not found at ${configPath}. Run "any-agent-alexa init" first.`);
    return 1;
  }

  let raw: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      log(`Config at ${configPath} is not a JSON object.`);
      return 1;
    }
    raw = parsed as Record<string, unknown>;
  } catch (error) {
    log(`Cannot read config at ${configPath}: ${(error as Error).message}`);
    return 1;
  }

  if (options.clear === true) {
    const security = raw["security"];
    if (security !== null && typeof security === "object" && !Array.isArray(security)) {
      const record = security as Record<string, unknown>;
      delete record["pinHash"];
      delete record["pinSalt"];
    }
    return commitConfig(configPath, raw, log, "Verbal PIN cleared from");
  }

  let pin = options.pin?.trim();
  if (pin === undefined || pin === "") {
    if (options.prompt !== undefined) {
      pin = (await options.prompt("Enter 4-8 digit verbal PIN")).trim();
    } else if (process.stdin.isTTY === true) {
      pin = (await readHiddenLine("Enter 4-8 digit verbal PIN")).trim();
    } else {
      log("No PIN provided. Pass --pin <digits> or run this command interactively.");
      return 1;
    }
  }

  if (!PIN_FORMAT_REGEX.test(pin)) {
    log("Invalid PIN: expected 4 to 8 ASCII digits.");
    return 1;
  }

  let hashed: { pinHash: string; pinSalt: string };
  try {
    hashed = hashPin(pin);
  } catch (error) {
    log((error as Error).message);
    return 1;
  }

  const security =
    raw["security"] !== null &&
    typeof raw["security"] === "object" &&
    !Array.isArray(raw["security"])
      ? (raw["security"] as Record<string, unknown>)
      : {};
  security["pinHash"] = hashed.pinHash;
  security["pinSalt"] = hashed.pinSalt;
  raw["security"] = security;

  return commitConfig(configPath, raw, log, "Verbal PIN saved to");
}

function commitConfig(
  configPath: string,
  raw: Record<string, unknown>,
  log: (line: string) => void,
  prefix: string
): number {
  try {
    parseConfig(raw);
  } catch (error) {
    log(`Config validation failed: ${(error as Error).message}`);
    return 1;
  }

  try {
    writeConfigAtomic(configPath, `${JSON.stringify(raw, null, 2)}\n`);
  } catch (error) {
    log(`Cannot write config at ${configPath}: ${(error as Error).message}`);
    return 1;
  }
  log(`${prefix} ${configPath} (mode 0600).`);
  return 0;
}
