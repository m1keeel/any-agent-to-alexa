import {
  confirm,
  intro,
  isCancel,
  log as clackLog,
  multiselect,
  note,
  outro,
  password,
  select,
  text,
  updateSettings,
  type Option,
} from '@clack/prompts'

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
  updateSettings({
    accessible: options.accessible === true,
    withGuide: true,
  })

  const common = { input, output }

  return {
    intro: (message: string) => intro(message, common),
    outro: (message: string) => outro(message, common),
    note: (message: string, title?: string) =>
      note(message, title ?? 'Note', common),
    log: {
      info: (message: string) => clackLog.info(message, { output }),
      success: (message: string) => clackLog.success(message, { output }),
      warn: (message: string) => clackLog.warn(message, { output }),
      error: (message: string) => clackLog.error(message, { output }),
      message: (message: string) => clackLog.message(message, { output }),
    },
    async text(promptOptions: TextPromptOptions): Promise<string | null> {
      const placeholder =
        promptOptions.placeholder ??
        (promptOptions.defaultValue !== undefined &&
        promptOptions.defaultValue !== ''
          ? promptOptions.defaultValue
          : undefined)
      const defaultValue = promptOptions.defaultValue
      const result = await text({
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
      return isCancel(result) ? null : result
    },
    async password(
      promptOptions: PasswordPromptOptions,
    ): Promise<string | null> {
      const result = await password({
        message: promptOptions.message,
        ...common,
        ...(promptOptions.validate !== undefined
          ? {
              validate: (value: string | undefined) =>
                promptOptions.validate?.(value ?? ''),
            }
          : {}),
      })
      return isCancel(result) ? null : result
    },
    async confirm(
      promptOptions: ConfirmPromptOptions,
    ): Promise<boolean | null> {
      const result = await confirm({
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
      return isCancel(result) ? null : result
    },
    async select<T extends string>(
      promptOptions: SelectPromptOptions<T>,
    ): Promise<T | null> {
      const result = await select<T>({
        message: promptOptions.message,
        options: promptOptions.options as Option<T>[],
        ...common,
        ...(promptOptions.initialValue !== undefined
          ? { initialValue: promptOptions.initialValue }
          : {}),
      })
      return isCancel(result) ? null : result
    },
    async multiselect<T extends string>(
      promptOptions: MultiSelectPromptOptions<T>,
    ): Promise<T[] | null> {
      const result = await multiselect<T>({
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
      return isCancel(result) ? null : result
    },
  }
}
