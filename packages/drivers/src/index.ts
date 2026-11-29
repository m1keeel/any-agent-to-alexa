export {
  ClaudeCodeConfigSchema,
  ClaudeCodeDriver,
  type ClaudeCodeConfig,
} from "./claude-code/index.js";
export { AcpConfigSchema, AcpDriver, type AcpConfig } from "./acp/index.js";
export {
  initializeAcp,
  type AcpHandshakeOptions,
  type AcpHandshakeResult,
} from "./acp/handshake.js";
export {
  OpenCodeConfigSchema,
  OpenCodeDriver,
  inspectOpenCodeConfig,
  type OpenCodeConfig,
  type OpenCodeDriverOptions,
} from "./opencode/index.js";
export {
  OPENCODE_VERSION_FLOORS,
  compareVersions,
  detectOpenCodeVersion,
  isSupportedOpenCodeVersion,
  parseOpenCodeVersion,
  type DetectVersionOptions,
  type ParsedOpenCodeVersion,
  type VersionCommandResult,
  type VersionCommandRunner,
  type VersionDetectionResult,
} from "./opencode/version.js";
export {
  OpenCodeTransportPreferenceSchema,
  OpenCodeVersionPreferenceSchema,
  selectOpenCodeTransport,
  type OpenCodeSelection,
  type OpenCodeSelectionErrorCode,
  type OpenCodeSelectionResult,
  type OpenCodeTransport,
  type OpenCodeTransportPreference,
  type OpenCodeVersionPreference,
  type SelectTransportOptions,
} from "./opencode/selection.js";
export {
  GenericCliConfigSchema,
  GenericCliDriver,
  type GenericCliConfig,
} from "./generic-cli/index.js";
export {
  DRIVER_KINDS,
  DriverRegistry,
  createDefaultRegistry,
  type DriverKind,
} from "./registry.js";
export {
  buildSpawnEnv,
  ensureWorkspaceDirectory,
  getJsonPath,
  isExecutableAvailable,
  tail,
  terminateChild,
} from "./shared/index.js";
