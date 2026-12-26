export {
  ClaudeCodeConfigSchema,
  ClaudeCodeDriver,
  type ClaudeCodeConfig,
} from './claude-code/index.js'
export {
  AcpConfigSchema,
  AcpDriver,
  type AcpConfig,
  type AcpDriverOptions,
} from './acp/index.js'
export {
  AcpProcessPool,
  buildAcpPoolKey,
  type AcpPoolKeyInput,
  type AcpProcessPoolOptions,
  type PoolableAcpConnection,
} from './acp/pool.js'
export {
  initializeAcp,
  type AcpHandshakeOptions,
  type AcpHandshakeResult,
} from './acp/handshake.js'
export { hasAcpCapability } from './acp/index.js'
export {
  OpenCodeConfigSchema,
  OpenCodeDriver,
  inspectOpenCodeConfig,
  type OpenCodeConfig,
  type OpenCodeDriverOptions,
} from './opencode/index.js'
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
} from './opencode/version.js'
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
} from './opencode/selection.js'
export {
  GenericCliConfigSchema,
  GenericCliDriver,
  type GenericCliConfig,
} from './generic-cli/index.js'
export {
  CodexConfigSchema,
  CodexDriver,
  buildCodexArgs,
  type CodexConfig,
} from './codex/index.js'
export {
  HermesConfigSchema,
  HermesDriver,
  HERMES_MINIMUM_VERSION,
  assertHermesVersion,
  compareHermesVersions,
  detectHermesVersion,
  inspectHermesConfig,
  isSupportedHermesVersion,
  parseHermesVersion,
  resolveHermesBinary,
  type HermesConfig,
  type HermesDriverOptions,
  type HermesInspection,
  type HermesVersionDetectionResult,
} from './hermes/index.js'
export {
  AntigravityConfigSchema,
  AntigravityDriver,
  AntigravityEffortSchema,
  ANTIGRAVITY_MINIMUM_VERSION,
  assertAntigravityVersion,
  buildAntigravityAcpArgs,
  buildAntigravityEnv,
  classifyAntigravityNotice,
  classifyAntigravityRpcError,
  compareAntigravityVersions,
  detectAntigravityVersion,
  inspectAntigravityConfig,
  isCompatibleAntigravityAcpHandshake,
  isSupportedAntigravityVersion,
  parseAntigravityVersion,
  resolveAntigravityBinary,
  type AntigravityConfig,
  type AntigravityDriverOptions,
  type AntigravityErrorClassification,
  type AntigravityErrorCode,
  type AntigravityInspection,
  type AntigravityRpcErrorInput,
  type AntigravityVersion,
  type AntigravityVersionDetectionResult,
  type DetectAntigravityVersionOptions,
} from './antigravity/index.js'
export {
  HttpAgentConfigSchema,
  HttpAgentDriver,
  type HttpAgentConfig,
  type HttpAgentDriverOptions,
} from './http-agent/index.js'
export {
  DRIVER_KINDS,
  DriverRegistry,
  createDefaultRegistry,
  type DriverKind,
} from './registry.js'
export {
  buildSpawnEnv,
  ensureWorkspaceDirectory,
  getJsonPath,
  isExecutableAvailable,
  tail,
  terminateChild,
} from './shared/index.js'
