import { describe, expect, it } from 'vitest'
import { isSqliteExperimentalWarning } from '../src/node-warnings.js'

describe('node warnings', () => {
  it('matches only the SQLite experimental warning', () => {
    expect(
      isSqliteExperimentalWarning(
        'SQLite is an experimental feature and might change at any time',
        'ExperimentalWarning',
      ),
    ).toBe(true)
    expect(
      isSqliteExperimentalWarning('SQLite is an experimental feature', {
        type: 'ExperimentalWarning',
      }),
    ).toBe(true)
    const error = new Error(
      'SQLite is an experimental feature and might change at any time',
    )
    error.name = 'ExperimentalWarning'
    expect(isSqliteExperimentalWarning(error, undefined)).toBe(true)
    expect(
      isSqliteExperimentalWarning(
        'SQLite is an experimental feature',
        'DeprecationWarning',
      ),
    ).toBe(false)
    expect(
      isSqliteExperimentalWarning(
        'Something else is experimental',
        'ExperimentalWarning',
      ),
    ).toBe(false)
  })
})
