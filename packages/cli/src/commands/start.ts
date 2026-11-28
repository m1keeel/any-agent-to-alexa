import {
  BridgeConfigSchema,
  loadConfig,
  SqliteStore,
  type BridgeConfig,
} from "@any-agent-alexa/core";
import {
  createBridgeRuntime,
  createBridgeServers,
  type BridgeRuntime,
  type BridgeServers,
} from "@any-agent-alexa/bridge-server";

export interface StartOptions {
  configPath?: string;
  port?: number;
  localPort?: number;
  log?: (line: string) => void;
  /** Disable SIGINT/SIGTERM registration (tests/embedding). */
  manageSignals?: boolean;
  /** Fastify/Pino logger toggle; production defaults to true. */
  logger?: boolean;
  /** Test/embedding hook invoked after both listeners are up. */
  onStarted?: (started: {
    runtime: BridgeRuntime;
    servers: BridgeServers;
  }) => void | Promise<void>;
}

function applyOverrides(config: BridgeConfig, options: StartOptions): BridgeConfig {
  if (options.port === undefined && options.localPort === undefined) {
    return config;
  }
  const candidate = {
    ...config,
    server: {
      ...config.server,
      port: options.port ?? config.server.port,
    },
    localApi: {
      ...config.localApi,
      port: options.localPort ?? config.localApi.port,
    },
  };
  return BridgeConfigSchema.parse(candidate);
}

/**
 * `any-agent-alexa start`: loads the validated config, performs crash recovery,
 * validates drivers, and serves the public + loopback listeners until SIGINT
 * or SIGTERM.
 */
export async function runStart(options: StartOptions = {}): Promise<number> {
  const log = options.log ?? ((line: string) => console.log(line));

  let config: BridgeConfig;
  try {
    config = applyOverrides(
      loadConfig(options.configPath !== undefined ? { path: options.configPath } : {}),
      options
    );
  } catch (error) {
    log(`Cannot load config: ${(error as Error).message}`);
    return 1;
  }

  let store: SqliteStore | undefined;
  try {
    const runtime = createBridgeRuntime(config);
    store = runtime.store;
    const servers = createBridgeServers({
      config,
      store: runtime.store,
      jobManager: runtime.jobManager,
      registry: runtime.registry,
      skill: runtime.skill,
      alexaVerifier: runtime.verifier,
      logger: options.logger ?? true,
    });

    let shuttingDown = false;
    const shutdown = async (signal: string): Promise<void> => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      log(`Received ${signal}, shutting down...`);
      await runtime.jobManager.shutdown().catch(() => undefined);
      await servers.close().catch(() => undefined);
      runtime.store.close();
      process.exit(0);
    };
    if (options.manageSignals !== false) {
      process.once("SIGINT", () => {
        void shutdown("SIGINT");
      });
      process.once("SIGTERM", () => {
        void shutdown("SIGTERM");
      });
    }

    await servers.start();
    log(`Alexa webhook listening on http://${config.server.host}:${config.server.port}/alexa`);
    if (config.localApi.enabled) {
      log(
        `Local admin API listening on http://${config.localApi.host}:${config.localApi.port}/api/status`
      );
    }
    log("Expose the webhook with Cloudflare Tunnel or Tailscale Funnel; keep /api private.");
    await options.onStarted?.({ runtime, servers });
    return 0;
  } catch (error) {
    log(`Failed to start bridge: ${(error as Error).message}`);
    store?.close();
    return 1;
  }
}
