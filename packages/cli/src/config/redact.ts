export const REDACTED_VALUE = '<redacted>'

const EXACT_SECRET_KEYS = new Set([
  'pin',
  'pinhash',
  'pinsalt',
  'password',
  'apikey',
  'bearertoken',
  'accesstoken',
  'refreshtoken',
  'token',
  'secret',
  'authorization',
  'headers',
])

const SECRET_KEY_FRAGMENTS = ['password', 'secret', 'apikey', 'authorization']

const SECRET_KEY_SUFFIXES = ['token', 'pinhash', 'pinsalt']

export function isSecretKey(key: string): boolean {
  const normalized = key.replace(/[-_\s]/g, '').toLowerCase()
  if (EXACT_SECRET_KEYS.has(normalized)) {
    return true
  }
  // Environment-variable and path references are configuration pointers, not
  // secret values (e.g. apiKeyEnv, bearerTokenEnv).
  if (normalized.endsWith('env') || normalized.endsWith('path')) {
    return false
  }
  if (SECRET_KEY_FRAGMENTS.some((fragment) => normalized.includes(fragment))) {
    return true
  }
  return SECRET_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
}

/**
 * Recursively replaces secret values with `<redacted>`. This is used for
 * human plans, `config show`, list commands and the JSON envelope. There is no
 * unredacted output mode.
 */
export function redactSecrets(
  value: unknown,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return '<circular>'
    }
    seen.add(value)
    try {
      return value.map((item) => redactSecrets(item, seen))
    } finally {
      seen.delete(value)
    }
  }
  if (value === null || typeof value !== 'object') {
    return value
  }
  if (seen.has(value)) {
    return '<circular>'
  }
  seen.add(value)
  try {
    const output: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      output[key] = isSecretKey(key)
        ? REDACTED_VALUE
        : redactSecrets(item, seen)
    }
    return output
  } finally {
    seen.delete(value)
  }
}

export function redactText(text: string, secrets: readonly string[]): string {
  let output = text
  for (const secret of secrets) {
    if (secret !== '') {
      output = output.split(secret).join(REDACTED_VALUE)
    }
  }
  return output
}
