const SQLITE_EXPERIMENTAL_WARNING = /^SQLite is an experimental feature\b/

function warningType(warning: unknown, typeOrOptions: unknown): unknown {
  if (typeof typeOrOptions === 'string') {
    return typeOrOptions
  }
  if (typeOrOptions !== null && typeof typeOrOptions === 'object') {
    const type = (typeOrOptions as { type?: unknown }).type
    if (type !== undefined) {
      return type
    }
  }
  return warning instanceof Error ? warning.name : undefined
}

export function isSqliteExperimentalWarning(
  warning: unknown,
  typeOrOptions: unknown,
): boolean {
  const message =
    warning instanceof Error
      ? warning.message
      : typeof warning === 'string'
        ? warning
        : ''
  if (!SQLITE_EXPERIMENTAL_WARNING.test(message)) {
    return false
  }
  return warningType(warning, typeOrOptions) === 'ExperimentalWarning'
}

let installed = false

export function suppressSqliteExperimentalWarning(): void {
  if (installed) {
    return
  }
  installed = true
  const originalEmitWarning = process.emitWarning
  process.emitWarning = ((...args: unknown[]) => {
    if (isSqliteExperimentalWarning(args[0], args[1])) {
      return
    }
    Reflect.apply(originalEmitWarning, process, args)
  }) as typeof process.emitWarning
}
