import { isAbsolute, relative, resolve, sep } from 'node:path'

const MAX_COMMAND_LENGTH = 512
const SHELL_SYNTAX_CHARS = new Set([
  '|',
  ';',
  '&',
  '`',
  '<',
  '>',
  '(',
  ')',
  '{',
  '}',
  '\\',
])
const COMMAND_WRAPPERS = new Set([
  'env',
  'sudo',
  'sh',
  'bash',
  'zsh',
  'xargs',
  'eval',
  'exec',
  'nohup',
  'timeout',
  'command',
])
const ALLOWED_EXECUTABLES = new Set([
  'ls',
  'find',
  'grep',
  'rg',
  'git',
  'cat',
  'head',
  'tail',
  'wc',
  'stat',
  'file',
  'pwd',
  'tree',
  'du',
])

const FIND_FORBIDDEN_PREDICATES = new Set([
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-delete',
  '-fprint',
  '-fprint0',
  '-fprintf',
  '-fls',
])
const FIND_VALUE_PREDICATES = new Set([
  '-maxdepth',
  '-mindepth',
  '-name',
  '-iname',
  '-path',
  '-ipath',
  '-type',
  '-size',
  '-mtime',
  '-newer',
])
const FIND_FLAG_PREDICATES = new Set([
  '-not',
  '!',
  '-o',
  '-a',
  '-and',
  '-or',
  '-prune',
  '-print',
  '-empty',
])

const GREP_FORBIDDEN_FLAGS = new Set([
  '--pre',
  '--pre-glob',
  '-z',
  '--search-zip',
  '--files-from',
])
const GREP_VALUE_SHORT_FLAGS = new Set(['A', 'B', 'C', 'e', 'm', 'g', 't'])
const GREP_NO_VALUE_SHORT_FLAGS = new Set([
  'n',
  'i',
  'r',
  'R',
  'l',
  'c',
  'H',
  'h',
  'w',
  'F',
  'E',
  'v',
])
const GREP_VALUE_LONG_FLAGS = new Set(['--glob', '--regexp', '--type'])
const GREP_NO_VALUE_LONG_FLAGS = new Set([
  '--files',
  '--hidden',
  '--no-heading',
  '--line-number',
])

const GIT_READ_ONLY_SUBCOMMANDS = new Set([
  'status',
  'log',
  'diff',
  'show',
  'rev-parse',
  'ls-files',
  'describe',
  'blame',
  'shortlog',
  'branch',
  'tag',
  'remote',
])
const GIT_BRANCH_LISTING_FLAGS = new Set([
  '-a',
  '--all',
  '-r',
  '--remotes',
  '-v',
  '-vv',
  '--list',
  '--show-current',
])

function hasForbiddenSyntax(command: string): boolean {
  let inSingle = false
  let inDouble = false
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]
    if (char === undefined) {
      continue
    }
    if (char === "'" && !inDouble) {
      inSingle = !inSingle
      continue
    }
    if (char === '"' && !inSingle) {
      inDouble = !inDouble
      continue
    }
    if (char === '\\') {
      return true
    }
    if (SHELL_SYNTAX_CHARS.has(char)) {
      return true
    }
    if (char === '$' && !inSingle) {
      return true
    }
  }
  return false
}

function tokenizeCommand(command: string): string[] | null {
  const tokens: string[] = []
  let current = ''
  let hasToken = false
  let quote: "'" | '"' | null = null
  for (const char of command) {
    if (quote !== null) {
      if (char === quote) {
        quote = null
      } else {
        current += char
      }
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      hasToken = true
      continue
    }
    if (char === ' ' || char === '\t') {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    current += char
    hasToken = true
  }
  if (quote !== null) {
    return null
  }
  if (hasToken) {
    tokens.push(current)
  }
  return tokens
}

function isSensitiveSegment(segment: string): boolean {
  const lower = segment.toLowerCase()
  if (lower === '' || lower === '.' || lower === '..') {
    return false
  }
  if (lower.includes('.env')) {
    return true
  }
  if (lower.startsWith('id_rsa') || lower.startsWith('id_ed25519')) {
    return true
  }
  if (lower.includes('.pem') || lower.includes('.key')) {
    return true
  }
  if (
    lower === '.ssh' ||
    lower === '.aws' ||
    lower === '.ask' ||
    lower.startsWith('.ssh') ||
    lower.startsWith('.aws') ||
    lower.startsWith('.ask')
  ) {
    return true
  }
  return /(?:secret|credential|token|password)/i.test(lower)
}

function isWithinWorkspace(target: string, workspaceCwd: string): boolean {
  const root = resolve(workspaceCwd)
  const resolvedTarget = resolve(target)
  const rel = relative(root, resolvedTarget)
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  )
}

function isSafeArgument(rawValue: string, workspaceCwd?: string): boolean {
  if (rawValue === '' || rawValue === '-') {
    return false
  }
  if (rawValue.startsWith('~') || rawValue.includes('\\')) {
    return false
  }
  const segments = rawValue.split('/')
  for (const segment of segments) {
    if (segment === '..') {
      return false
    }
    if (isSensitiveSegment(segment)) {
      return false
    }
  }
  if (/^[A-Za-z]:/.test(rawValue)) {
    return false
  }
  if (isAbsolute(rawValue)) {
    if (workspaceCwd === undefined) {
      return false
    }
    if (!isWithinWorkspace(rawValue, workspaceCwd)) {
      return false
    }
  }
  return true
}

export function isSafeReadOnlyWorkingDirectory(
  rawCwd: string,
  workspaceCwd?: string,
): boolean {
  if (typeof rawCwd !== 'string') {
    return false
  }
  const trimmed = rawCwd.trim()
  if (
    trimmed === '' ||
    trimmed.includes('\0') ||
    trimmed.includes('\n') ||
    trimmed.includes('\r') ||
    trimmed.includes('\\')
  ) {
    return false
  }
  if (trimmed.startsWith('~')) {
    return false
  }
  const segments = trimmed.split('/')
  for (const segment of segments) {
    if (segment === '..') {
      return false
    }
    if (isSensitiveSegment(segment)) {
      return false
    }
  }
  if (/^[A-Za-z]:/.test(trimmed)) {
    return false
  }
  if (workspaceCwd === undefined) {
    return false
  }
  if (isAbsolute(trimmed)) {
    return isWithinWorkspace(trimmed, workspaceCwd)
  }
  return isWithinWorkspace(resolve(workspaceCwd, trimmed), workspaceCwd)
}

function areArgumentsSafe(
  args: readonly string[],
  workspaceCwd?: string,
): boolean {
  for (const arg of args) {
    if (!isSafeArgument(arg, workspaceCwd)) {
      return false
    }
    const equalsIndex = arg.indexOf('=')
    if (arg.startsWith('-') && equalsIndex > 0) {
      if (!isSafeArgument(arg.slice(equalsIndex + 1), workspaceCwd)) {
        return false
      }
    }
  }
  return true
}

function isAllowedLsFlag(arg: string): boolean {
  if (/^-[aA1hlRrStFd]+$/.test(arg)) {
    return true
  }
  if (
    arg === '--all' ||
    arg === '--almost-all' ||
    arg === '--human-readable' ||
    arg === '--classify' ||
    arg === '--color' ||
    arg.startsWith('--color=')
  ) {
    return true
  }
  return false
}

function validateLs(args: readonly string[]): boolean {
  let optionsEnded = false
  for (const arg of args) {
    if (!optionsEnded && arg === '--') {
      optionsEnded = true
      continue
    }
    if (optionsEnded || arg === '-' || !arg.startsWith('-')) {
      continue
    }
    if (!isAllowedLsFlag(arg)) {
      return false
    }
  }
  return true
}

function validateFind(args: readonly string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === undefined) {
      continue
    }
    if (FIND_FORBIDDEN_PREDICATES.has(arg)) {
      return false
    }
    if (arg === '!' || arg.startsWith('-')) {
      if (FIND_FLAG_PREDICATES.has(arg)) {
        continue
      }
      if (FIND_VALUE_PREDICATES.has(arg)) {
        const value = args[index + 1]
        if (value === undefined) {
          return false
        }
        index += 1
        continue
      }
      return false
    }
  }
  return true
}

function isSafeGrepPattern(rawValue: string): boolean {
  return rawValue !== '' && !rawValue.includes('\0') && !rawValue.includes('\\')
}

function validateGrepFlagValue(
  flag: string,
  value: string,
  workspaceCwd?: string,
): boolean {
  if (flag === 'e' || flag === '--regexp') {
    return isSafeGrepPattern(value)
  }
  return isSafeArgument(value, workspaceCwd)
}

function validateGrep(args: readonly string[], workspaceCwd?: string): boolean {
  let optionsEnded = false
  let explicitPattern = false
  let filesMode = false
  const positional: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === undefined) {
      continue
    }
    if (optionsEnded) {
      positional.push(arg)
      continue
    }
    if (arg === '--') {
      optionsEnded = true
      continue
    }
    if (arg === '-' || !arg.startsWith('-')) {
      positional.push(arg)
      continue
    }
    if (GREP_FORBIDDEN_FLAGS.has(arg)) {
      return false
    }
    if (arg.startsWith('--')) {
      const equalsIndex = arg.indexOf('=')
      const flag = equalsIndex > 0 ? arg.slice(0, equalsIndex) : arg
      if (GREP_FORBIDDEN_FLAGS.has(flag)) {
        return false
      }
      if (flag === '--color') {
        if (
          equalsIndex > 0 &&
          !isSafeArgument(arg.slice(equalsIndex + 1), workspaceCwd)
        ) {
          return false
        }
        continue
      }
      if (GREP_NO_VALUE_LONG_FLAGS.has(arg)) {
        if (flag === '--files' && equalsIndex < 0) {
          filesMode = true
        }
        continue
      }
      if (GREP_NO_VALUE_LONG_FLAGS.has(flag)) {
        return false
      }
      if (GREP_VALUE_LONG_FLAGS.has(flag)) {
        if (equalsIndex > 0) {
          const value = arg.slice(equalsIndex + 1)
          if (!validateGrepFlagValue(flag, value, workspaceCwd)) {
            return false
          }
          if (flag === '--regexp') {
            explicitPattern = true
          }
          continue
        }
        const value = args[index + 1]
        if (value === undefined) {
          return false
        }
        if (!validateGrepFlagValue(flag, value, workspaceCwd)) {
          return false
        }
        if (flag === '--regexp') {
          explicitPattern = true
        }
        index += 1
        continue
      }
      return false
    }
    const cluster = arg.slice(1)
    for (
      let clusterIndex = 0;
      clusterIndex < cluster.length;
      clusterIndex += 1
    ) {
      const letter = cluster[clusterIndex]
      if (letter === undefined) {
        continue
      }
      if (GREP_NO_VALUE_SHORT_FLAGS.has(letter)) {
        continue
      }
      if (GREP_VALUE_SHORT_FLAGS.has(letter)) {
        const attachedValue =
          clusterIndex < cluster.length - 1
            ? cluster.slice(clusterIndex + 1)
            : undefined
        const value = attachedValue ?? args[index + 1]
        if (value === undefined) {
          return false
        }
        if (!validateGrepFlagValue(letter, value, workspaceCwd)) {
          return false
        }
        if (letter === 'e') {
          explicitPattern = true
        }
        if (attachedValue === undefined) {
          index += 1
        }
        break
      }
      return false
    }
  }

  if (explicitPattern || filesMode) {
    return positional.every((arg) => isSafeArgument(arg, workspaceCwd))
  }
  const pattern = positional[0]
  if (pattern !== undefined && !isSafeGrepPattern(pattern)) {
    return false
  }
  return positional.slice(1).every((arg) => isSafeArgument(arg, workspaceCwd))
}

function isForbiddenGitFlag(arg: string): boolean {
  if (arg.startsWith('-c')) {
    return true
  }
  if (arg === '-o' || /^-o[^-]/.test(arg)) {
    return true
  }
  for (const flag of [
    '--config-env',
    '--exec-path',
    '--git-dir',
    '--work-tree',
    '--upload-pack',
  ]) {
    if (arg === flag || arg.startsWith(`${flag}=`)) {
      return true
    }
  }
  if (arg === '--ext-diff' || arg === '--textconv') {
    return true
  }
  if (arg === '--output' || arg.startsWith('--output=')) {
    return true
  }
  if (arg.startsWith('--output-indicator-')) {
    return true
  }
  return false
}

function validateGit(args: readonly string[], workspaceCwd?: string): boolean {
  let index = 0
  while (index < args.length) {
    const arg = args[index]
    if (arg === undefined) {
      return false
    }
    if (arg === '--no-pager') {
      index += 1
      continue
    }
    if (arg === '-C') {
      const dir = args[index + 1]
      if (
        dir === undefined ||
        !isSafeReadOnlyWorkingDirectory(dir, workspaceCwd)
      ) {
        return false
      }
      index += 2
      continue
    }
    if (arg.startsWith('-')) {
      return false
    }
    break
  }
  const subcommand = args[index]
  if (subcommand === undefined || !GIT_READ_ONLY_SUBCOMMANDS.has(subcommand)) {
    return false
  }
  const rest = args.slice(index + 1)
  for (const arg of rest) {
    if (isForbiddenGitFlag(arg)) {
      return false
    }
  }
  if (subcommand === 'branch') {
    return rest.every((arg) => GIT_BRANCH_LISTING_FLAGS.has(arg))
  }
  if (subcommand === 'tag') {
    return rest.every((arg) => arg === '-l' || arg === '--list')
  }
  if (subcommand === 'remote') {
    return rest.every((arg) => arg === '-v' || arg === '--verbose')
  }
  return true
}

function validateFileRead(args: readonly string[]): boolean {
  let optionsEnded = false
  for (const arg of args) {
    if (!optionsEnded && arg === '--') {
      optionsEnded = true
      continue
    }
    if (optionsEnded || arg === '-' || !arg.startsWith('-')) {
      continue
    }
    if (arg === '-f' || arg === '-F' || arg === '--follow') {
      return false
    }
    if (arg.startsWith('--follow=')) {
      return false
    }
    if (/^-[^-]*[fF]/.test(arg)) {
      return false
    }
  }
  return true
}

function validateFile(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === '--compile' || /^-[^-]*C/.test(arg)) {
      return false
    }
  }
  return true
}

function validateTree(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === '--output' || arg.startsWith('--output=')) {
      return false
    }
    if (/^-[^-]*o/.test(arg)) {
      return false
    }
  }
  return true
}

export function isSafeReadOnlyShellCommand(
  rawCommand: string,
  workspaceCwd?: string,
): boolean {
  if (
    rawCommand.trim() === '' ||
    rawCommand.length > MAX_COMMAND_LENGTH ||
    rawCommand.includes('\0') ||
    rawCommand.includes('\n') ||
    rawCommand.includes('\r')
  ) {
    return false
  }
  if (/^\s*[A-Za-z_][A-Za-z0-9_]*=/.test(rawCommand)) {
    return false
  }
  if (hasForbiddenSyntax(rawCommand)) {
    return false
  }
  const tokens = tokenizeCommand(rawCommand)
  if (tokens === null || tokens.length === 0) {
    return false
  }
  const executable = tokens[0]
  if (
    executable === undefined ||
    executable.includes('/') ||
    COMMAND_WRAPPERS.has(executable) ||
    !ALLOWED_EXECUTABLES.has(executable)
  ) {
    return false
  }
  const args = tokens.slice(1)
  if (executable !== 'grep' && executable !== 'rg') {
    if (!areArgumentsSafe(args, workspaceCwd)) {
      return false
    }
  }
  switch (executable) {
    case 'ls':
      return validateLs(args)
    case 'find':
      return validateFind(args)
    case 'grep':
    case 'rg':
      return validateGrep(args, workspaceCwd)
    case 'git':
      return validateGit(args, workspaceCwd)
    case 'cat':
    case 'head':
    case 'tail':
      return validateFileRead(args)
    case 'file':
      return validateFile(args)
    case 'tree':
      return validateTree(args)
    case 'wc':
    case 'stat':
    case 'pwd':
    case 'du':
      return true
    default:
      return false
  }
}
