/**
 * Typed errors used across the bridge. Every error carries a stable machine
 * code so Alexa responses, audit logs and the admin API stay consistent.
 */

export class BridgeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

export class ConfigError extends BridgeError {
  constructor(code: string, message: string) {
    super(code, message);
  }
}

export class PolicyError extends BridgeError {
  constructor(code: string, message: string) {
    super(code, message);
  }
}

export class DriverError extends BridgeError {
  constructor(code: string, message: string) {
    super(code, message);
  }
}

export class RouterError extends BridgeError {
  constructor(code: string, message: string) {
    super(code, message);
  }
}
