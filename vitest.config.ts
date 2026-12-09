import { availableParallelism } from 'node:os'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const fromRoot = (relative: string): string =>
  fileURLToPath(new URL(relative, import.meta.url))

export default defineConfig({
  resolve: {
    alias: {
      '@any-agent-alexa/core': fromRoot('./packages/core/src/index.ts'),
      '@any-agent-alexa/drivers': fromRoot('./packages/drivers/src/index.ts'),
      '@any-agent-alexa/alexa-skill': fromRoot(
        './packages/alexa-skill/src/index.ts',
      ),
      '@any-agent-alexa/bridge-server': fromRoot(
        './packages/bridge-server/src/index.ts',
      ),
    },
  },
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    setupFiles: ['./vitest.setup.ts'],
    environment: 'node',
    testTimeout: 20000,
    hookTimeout: 20000,
    pool: 'forks',
    poolOptions: {
      forks: {
        isolate: false,
        maxForks: Math.max(2, availableParallelism() - 1),
      },
    },
    restoreMocks: true,
  },
})
