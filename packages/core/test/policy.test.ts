import { describe, expect, it } from "vitest";
import {
  PIN_FORMAT_REGEX,
  PolicyEngine,
  PolicyError,
  hashPin,
  resolveEffectiveSecurityMode,
  verifyPin,
} from "../src/index.js";
import { makeConfig } from "./helpers.js";

function policyConfig(options: { pin?: string } = {}): ReturnType<typeof makeConfig> {
  return makeConfig((input) => {
    input["defaults"] = { securityMode: "read-only" };
    input["agents"] = {
      reader: {
        driver: "claude-code",
        displayName: "Reader",
        aliases: [],
        enabled: true,
        driverConfig: {},
      },
      writer: {
        driver: "claude-code",
        displayName: "Writer",
        aliases: [],
        enabled: true,
        securityMode: "confirm-write",
        driverConfig: {},
      },
      auto: {
        driver: "opencode",
        displayName: "Auto",
        aliases: [],
        enabled: true,
        securityMode: "auto",
        driverConfig: {},
      },
    };
    input["workspaces"] = {
      docs: {
        path: "/tmp/docs",
        displayName: "Docs",
        aliases: [],
        securityModeOverrides: { reader: "auto", auto: "confirm-write" },
      },
    };
    if (options.pin !== undefined) {
      input["security"] = hashPin(options.pin);
    }
  });
}

describe("PolicyEngine", () => {
  it("applies workspace override > agent > defaults > read-only", () => {
    const config = policyConfig();
    expect(resolveEffectiveSecurityMode(config, "reader", "docs")).toBe("auto");
    expect(resolveEffectiveSecurityMode(config, "reader", null)).toBe("read-only");
    expect(resolveEffectiveSecurityMode(config, "auto", "docs")).toBe("confirm-write");
    expect(resolveEffectiveSecurityMode(config, "auto", null)).toBe("auto");
    expect(resolveEffectiveSecurityMode(config, "writer", null)).toBe("confirm-write");
  });

  it("falls back to read-only when nothing is configured", () => {
    const config = makeConfig((input) => {
      input["defaults"] = {};
    });
    expect(resolveEffectiveSecurityMode(config, "claude", null)).toBe("read-only");
  });

  it("allows read-only, confirm-write and auto in Phase 2", () => {
    const engine = new PolicyEngine(policyConfig({ pin: "1234" }));
    expect(engine.isAllowed("read-only")).toBe(true);
    expect(engine.isAllowed("confirm-write")).toBe(true);
    expect(engine.isAllowed("auto")).toBe(true);
  });
});

describe("PIN hashing", () => {
  it("accepts exactly 4 digits and rejects other formats", () => {
    expect(PIN_FORMAT_REGEX.test("1234")).toBe(true);
    expect(PIN_FORMAT_REGEX.test("123")).toBe(false);
    expect(PIN_FORMAT_REGEX.test("12345")).toBe(false);
    expect(PIN_FORMAT_REGEX.test("12345678")).toBe(false);
    expect(PIN_FORMAT_REGEX.test("123456789")).toBe(false);
    expect(PIN_FORMAT_REGEX.test("12a4")).toBe(false);
    expect(PIN_FORMAT_REGEX.test(" 1234 ")).toBe(false);
  });

  it("hashes only 4-digit PINs and rejects 3 or 5-8 digits", () => {
    expect(hashPin("1234").pinHash).toMatch(/^[0-9a-f]{64}$/);
    for (const invalid of ["123", "12345", "12345678"]) {
      expect(() => hashPin(invalid)).toThrowError(PolicyError);
    }
    const hashed = hashPin("1234");
    expect(verifyPin("1234", hashed.pinHash, hashed.pinSalt)).toBe(true);
    expect(verifyPin("12345", hashed.pinHash, hashed.pinSalt)).toBe(false);
  });

  it("hashes with a random salt and verifies only the right PIN", () => {
    const first = hashPin("4321");
    const second = hashPin("4321");
    expect(first.pinHash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.pinSalt).toMatch(/^[0-9a-f]{32}$/);
    expect(second.pinSalt).not.toBe(first.pinSalt);
    expect(second.pinHash).not.toBe(first.pinHash);

    expect(verifyPin("4321", first.pinHash, first.pinSalt)).toBe(true);
    expect(verifyPin(" 4321 ", first.pinHash, first.pinSalt)).toBe(true);
    expect(verifyPin("1234", first.pinHash, first.pinSalt)).toBe(false);
    expect(verifyPin("12", first.pinHash, first.pinSalt)).toBe(false);
    expect(verifyPin("43210", first.pinHash, first.pinSalt)).toBe(false);
    expect(verifyPin("4321", "not-hex", first.pinSalt)).toBe(false);
  });

  it("uses an explicitly supplied salt deterministically", () => {
    const salt = "00".repeat(16);
    const a = hashPin("9876", salt);
    const b = hashPin("9876", salt);
    expect(a).toEqual(b);
  });

  it("throws PIN_INVALID_FORMAT for invalid PINs", () => {
    try {
      hashPin("12345");
      expect.unreachable("expected invalid PIN to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(PolicyError);
      expect((error as PolicyError).code).toBe("PIN_INVALID_FORMAT");
      expect((error as PolicyError).message).toBe("PIN must be exactly 4 digits");
    }
  });
});

describe("PolicyEngine PIN helpers", () => {
  it("reports whether a PIN is configured", () => {
    expect(new PolicyEngine(policyConfig()).hasConfiguredPin()).toBe(false);
    expect(new PolicyEngine(policyConfig({ pin: "1234" })).hasConfiguredPin()).toBe(true);
  });

  it("verifies the configured user PIN and fails closed without one", () => {
    const withPin = new PolicyEngine(policyConfig({ pin: "2468" }));
    expect(withPin.verifyUserPin("2468")).toBe(true);
    expect(withPin.verifyUserPin("1357")).toBe(false);

    const withoutPin = new PolicyEngine(policyConfig());
    expect(withoutPin.verifyUserPin("2468")).toBe(false);
  });
});
