import { describe, expect, it } from "vitest";
import {
  PolicyEngine,
  PolicyError,
  assertPhase1PolicyAllowed,
  resolveEffectiveSecurityMode,
} from "../src/index.js";
import { makeConfig } from "./helpers.js";

function policyConfig(): ReturnType<typeof makeConfig> {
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

  it("allows read-only and auto", () => {
    expect(() => assertPhase1PolicyAllowed("read-only")).not.toThrow();
    expect(() => assertPhase1PolicyAllowed("auto")).not.toThrow();
  });

  it("fails closed for confirm-write in Phase 1", () => {
    try {
      assertPhase1PolicyAllowed("confirm-write");
      expect.unreachable("expected confirm-write to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(PolicyError);
      expect((error as PolicyError).code).toBe("POLICY_CONFIRM_WRITE_UNSUPPORTED_IN_PHASE1");
      expect((error as PolicyError).message).toContain("Phase 2");
    }
    const engine = new PolicyEngine(policyConfig());
    expect(engine.isAllowed("confirm-write")).toBe(false);
    expect(() => engine.assertAllowed("confirm-write")).toThrow(PolicyError);
  });
});
