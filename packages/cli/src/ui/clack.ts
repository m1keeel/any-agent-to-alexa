import { createRequire } from 'node:module'
import type * as ClackPrompts from '@clack/prompts'

export type ClackPromptModule = typeof ClackPrompts
type Option<T extends string> = ClackPrompts.Option<T>

const requireFromCli = createRequire(import.meta.url)
let defaultClackModule: ClackPromptModule | undefined

function loadDefaultClackModule(): ClackPromptModule {
  if (defaultClackModule === undefined) {
    defaultClackModule = requireFromCli('@clack/prompts') as ClackPromptModule
  }
  return defaultClackModule
}

export interface PromptOption<T extends string> {
  value: T
  label: string
  hint?: string
  disabled?: boolean
}

export interface TextPromptOptions {
  message: string
  defaultValue?: string
  placeholder?: string
  validate?: (value: string) => string | Error | undefined
}

export interface PasswordPromptOptions {
  message: string
  validate?: (value: string) => string | Error | undefined
}

export interface ConfirmPromptOptions {
  message: string
  initialValue?: boolean
  active?: string
  inactive?: string
}

export interface SelectPromptOptions<T extends string> {
  message: string
  options: ReadonlyArray<PromptOption<T>>
  initialValue?: T
}

export interface MultiSelectPromptOptions<T extends string> {
  message: string
  options: ReadonlyArray<PromptOption<T>>
  initialValues?: readonly T[]
  required?: boolean
}

export interface PromptAdapter {
  intro(message: string): void
  outro(message: string): void
  note(message: string, title?: string): void
  log: {
    info(message: string): void
    success(message: string): void
    warn(message: string): void
    error(message: string): void
    message(message: string): void
  }
  text(options: TextPromptOptions): Promise<string | null>
  password(options: PasswordPromptOptions): Promise<string | null>
  confirm(options: ConfirmPromptOptions): Promise<boolean | null>
  select<T extends string>(options: SelectPromptOptions<T>): Promise<T | null>
  multiselect<T extends string>(
    options: MultiSelectPromptOptions<T>,
  ): Promise<T[] | null>
}

export interface ClackPromptAdapterOptions {
  accessible?: boolean
  input?: NodeJS.ReadStream
  output?: NodeJS.WriteStream
  /** Test seam overriding the lazy `@clack/prompts` loader. */
  loadClack?: () => ClackPromptModule
}

/**
 * Clack writes prompts to the provided output stream. AATA reserves stdout for
 * structured/simple command output, so all prompt UI and progress goes to
 * stderr.
 */
export function createClackPromptAdapter(
  options: ClackPromptAdapterOptions = {},
): PromptAdapter {
  const input = options.input ?? process.stdin
  const output = options.output ?? process.stderr
  const common = { input, output }
  const loadClack = options.loadClack ?? loadDefaultClackModule
  let clackModule: ClackPromptModule | null = null

  const getClack = (): ClackPromptModule => {
    if (clackModule === null) {
      const loaded = loadClack()
      loaded.updateSettings({
        accessible: options.accessible === true,
        withGuide: true,
      })
      clackModule = loaded
    }
    return clackModule
  }

  // Synchronous methods load `@clack/prompts` on demand so their output keeps
  // its position relative to surrounding CLI output.
  const runSync = (
    task: (clack: ClackPromptModule) => void,
    fallback: () => void,
  ): void => {
    let clack: ClackPromptModule
    try {
      clack = getClack()
    } catch {
      fallback()
      return
    }
    task(clack)
  }

  const writeFallback = (message: string): void => {
    output.write(`${message}\n`)
  }

  return {
    intro: (message: string) => {
      runSync(
        (clack) => clack.intro(message, common),
        () => writeFallback(message),
      )
    },
    outro: (message: string) => {
      runSync(
        (clack) => clack.outro(message, common),
        () => {
          output.write(`${message}\n\n`)
        },
      )
    },
    note: (message: string, title?: string) => {
      runSync(
        (clack) => clack.note(message, title ?? 'Note', common),
        () => writeFallback(`${title ?? 'Note'}: ${message}`),
      )
    },
    log: {
      info: (message: string) => {
        runSync(
          (clack) => clack.log.info(message, { output }),
          () => writeFallback(message),
        )
      },
      success: (message: string) => {
        runSync(
          (clack) => clack.log.success(message, { output }),
          () => writeFallback(message),
        )
      },
      warn: (message: string) => {
        runSync(
          (clack) => clack.log.warn(message, { output }),
          () => writeFallback(message),
        )
      },
      error: (message: string) => {
        runSync(
          (clack) => clack.log.error(message, { output }),
          () => writeFallback(message),
        )
      },
      message: (message: string) => {
        runSync(
          (clack) => clack.log.message(message, { output }),
          () => writeFallback(message),
        )
      },
    },
    async text(promptOptions: TextPromptOptions): Promise<string | null> {
      const clack = getClack()
      const placeholder =
        promptOptions.placeholder ??
        (promptOptions.defaultValue !== undefined &&
        promptOptions.defaultValue !== ''
          ? promptOptions.defaultValue
          : undefined)
      const defaultValue = promptOptions.defaultValue
      const result = await clack.text({
        message: promptOptions.message,
        ...common,
        ...(defaultValue !== undefined ? { defaultValue } : {}),
        ...(placeholder !== undefined && placeholder !== ''
          ? { placeholder }
          : {}),
        ...(promptOptions.validate !== undefined
          ? {
              validate: (value: string | undefined) => {
                const effective =
                  defaultValue !== undefined &&
                  (value === undefined || value === '')
                    ? defaultValue
                    : (value ?? '')
                return promptOptions.validate?.(effective)
              },
            }
          : {}),
      })
      return clack.isCancel(result) ? null : result
    },
    async password(
      promptOptions: PasswordPromptOptions,
    ): Promise<string | null> {
      const clack = getClack()
      const result = await clack.password({
        message: promptOptions.message,
        ...common,
        ...(promptOptions.validate !== undefined
          ? {
              validate: (value: string | undefined) =>
                promptOptions.validate?.(value ?? ''),
            }
          : {}),
      })
      return clack.isCancel(result) ? null : result
    },
    async confirm(
      promptOptions: ConfirmPromptOptions,
    ): Promise<boolean | null> {
      const clack = getClack()
      const result = await clack.confirm({
        message: promptOptions.message,
        ...common,
        ...(promptOptions.initialValue !== undefined
          ? { initialValue: promptOptions.initialValue }
          : {}),
        ...(promptOptions.active !== undefined
          ? { active: promptOptions.active }
          : {}),
        ...(promptOptions.inactive !== undefined
          ? { inactive: promptOptions.inactive }
          : {}),
      })
      return clack.isCancel(result) ? null : result
    },
    async select<T extends string>(
      promptOptions: SelectPromptOptions<T>,
    ): Promise<T | null> {
      const clack = getClack()
      const result = await clack.select<T>({
        message: promptOptions.message,
        options: promptOptions.options as Option<T>[],
        ...common,
        ...(promptOptions.initialValue !== undefined
          ? { initialValue: promptOptions.initialValue }
          : {}),
      })
      return clack.isCancel(result) ? null : result
    },
    async multiselect<T extends string>(
      promptOptions: MultiSelectPromptOptions<T>,
    ): Promise<T[] | null> {
      const clack = getClack()
      const result = await clack.multiselect<T>({
        message: promptOptions.message,
        options: promptOptions.options as Option<T>[],
        ...common,
        ...(promptOptions.initialValues !== undefined
          ? { initialValues: promptOptions.initialValues }
          : {}),
        ...(promptOptions.required !== undefined
          ? { required: promptOptions.required }
          : {}),
      })
      return clack.isCancel(result) ? null : result
    },
  }
}
