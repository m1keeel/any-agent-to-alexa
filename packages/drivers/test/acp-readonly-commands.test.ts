import { describe, expect, it } from 'vitest'
import {
  isSafeReadOnlyShellCommand,
  isSafeReadOnlyWorkingDirectory,
} from '../src/acp/readonly-commands.js'

describe('isSafeReadOnlyShellCommand', () => {
  it.each([
    ['ls -la /ws', '/ws'],
    ['ls -lah /ws', '/ws'],
    ["find /ws -maxdepth 3 -not -path '*/.*'", '/ws'],
    ['find /ws -name "*.ts" -type f', '/ws'],
    ['git status', '/ws'],
    ['git log -n 5', '/ws'],
    ['git diff --stat', '/ws'],
    ['git branch -a', '/ws'],
    ['git tag -l', '/ws'],
    ['git remote -v', '/ws'],
    ['rg pattern /ws', '/ws'],
    ['rg -n pattern /ws', '/ws'],
    ['rg tokenCount src/', '/ws'],
    ['grep -rn token src/', '/ws'],
    ['grep -e greeting src/', '/ws'],
    ['grep -e secret src/', '/ws'],
    ['grep --regexp=token src/', '/ws'],
    ['git --no-pager status', '/ws'],
    ['git -C . status', '/ws'],
    ['git -C src log -n 5', '/ws'],
    ['ls -lA', '/ws'],
    ['grep -rn pattern /ws', '/ws'],
    ['grep --glob *.ts pattern /ws', '/ws'],
    ['cat README.md', '/ws'],
    ['head -n 20 README.md', '/ws'],
    ['tail -n 20 README.md', '/ws'],
    ['wc -l README.md', '/ws'],
    ['stat README.md', '/ws'],
    ['file README.md', '/ws'],
    ['pwd', '/ws'],
    ['tree -L 2', '/ws'],
    ['du -sh .', '/ws'],
    ['ls -la .', undefined],
    ['git status --short', undefined],
    ['find . -name "*.ts" -type f', undefined],
    ['cat README.md', undefined],
  ])('allows safe read-only command %j', (command, workspaceCwd) => {
    expect(isSafeReadOnlyShellCommand(command, workspaceCwd)).toBe(true)
  })

  it.each([
    'ls; rm -rf /',
    'ls | sh',
    'ls & rm',
    'ls $(whoami)',
    'ls `whoami`',
    'ls $HOME',
    'ls "$HOME"',
    'ls < input.txt',
    'ls > output.txt',
    'ls (foo)',
    'ls {foo}',
    'ls \\foo',
    'find . -exec rm {} +',
    'find . -execdir rm {} +',
    'find . -ok rm {} +',
    'find . -delete',
    'find . -fprint /tmp/out',
    'git -c core.fsmonitor=evil status',
    'git --config-env=x=y status',
    'git --git-dir=/tmp/repo status',
    'git --work-tree=/tmp/repo status',
    'git --exec-path=/tmp status',
    'git --upload-pack=evil status',
    'git diff --ext-diff',
    'git show --textconv',
    'git log --output=/tmp/out',
    'git log --output-indicator-new=x',
    'git checkout .',
    'git switch main',
    'git reset --hard',
    'git clean -fd',
    'git commit -m x',
    'git push origin main',
    'git pull',
    'git fetch',
    'git merge main',
    'git rebase main',
    'git stash',
    'git config user.name x',
    'git gc',
    'git apply patch.diff',
    'git branch new-branch',
    'git tag v1.0',
    'git remote add origin url',
    'cat .env',
    'cat .env.local',
    'cat id_rsa',
    'cat id_ed25519',
    'cat server.key',
    'cat cert.pem',
    'cat client_secret.json',
    'cat credentials.yaml',
    'cat api_token.txt',
    'cat password.txt',
    'cat ~/.ssh/id_rsa',
    'cat ../outside',
    'cat sub/../../outside',
    'ls /etc',
    'grep --pre evil pattern /ws',
    'grep --pre=evil pattern /ws',
    'rg --pre-glob *.js pattern /ws',
    'rg -z pattern /ws',
    'rg --search-zip pattern /ws',
    'rg --files-from /etc/passwd',
    'rg token .env',
    'grep -e token ../.env',
    "rg -g '*.env' foo src/",
    'rg --files .env',
    'git -C .. status',
    'git -C /etc status',
    'git -C .ssh status',
    'git -c core.pager=sh status',
    'git -C',
    'grep -e',
    'tail -f app.log',
    'tail -F app.log',
    'tail --follow app.log',
    'head -f app.log',
    'file -C',
    'tree -o /tmp/out',
    'bash -c ls',
    'sh -c ls',
    'env ls',
    'sudo ls',
    'xargs ls',
    'eval ls',
    'exec ls',
    'nohup ls',
    'timeout 5 ls',
    'command ls',
    'FOO=1 ls',
    'FOO=bar BAZ=1 ls',
  ])('rejects unsafe command %j', (command) => {
    expect(isSafeReadOnlyShellCommand(command, '/ws')).toBe(false)
  })

  it.each([
    '',
    '   ',
    '\t',
    `ls ${'a'.repeat(510)}`,
    'ls\0foo',
    'ls\nrm',
    'ls\rrm',
    "ls 'unterminated",
    'ls "unterminated',
    'ls -la /tmp/a',
    'ls -i',
    'ls --unknown',
    'find . -unknown',
    'grep --unknown pattern',
    'find /ws -maxdepth',
    'cat -',
    '/bin/ls',
    'unknown-command',
  ])('fails closed for malformed or disallowed command %j', (command) => {
    expect(isSafeReadOnlyShellCommand(command, '/ws')).toBe(false)
  })

  it('fails closed on absolute paths when workspaceCwd is omitted', () => {
    expect(
      isSafeReadOnlyShellCommand('git diff --no-index /etc/passwd /etc/hosts'),
    ).toBe(false)
    expect(isSafeReadOnlyShellCommand('cat /etc/hosts')).toBe(false)
    expect(isSafeReadOnlyShellCommand('ls -la /ws')).toBe(false)
    expect(isSafeReadOnlyShellCommand('ls -la')).toBe(true)
    expect(isSafeReadOnlyShellCommand('cat README.md')).toBe(true)
    expect(isSafeReadOnlyShellCommand('git status --short')).toBe(true)
    expect(isSafeReadOnlyShellCommand('find . -name "*.ts"')).toBe(true)
  })
})

describe('isSafeReadOnlyWorkingDirectory', () => {
  it.each([
    ['/ws', '/ws'],
    ['/ws/src', '/ws'],
    ['/ws', '/ws/'],
    ['.', '/ws'],
    ['src', '/ws'],
  ])('allows confined working directory %j in %j', (cwd, workspaceCwd) => {
    expect(isSafeReadOnlyWorkingDirectory(cwd, workspaceCwd)).toBe(true)
  })

  it.each([
    ['/etc', '/ws'],
    ['/ws2', '/ws'],
    ['../outside', '/ws'],
    ['sub/../../outside', '/ws'],
    ['~/repo', '/ws'],
    ['~', '/ws'],
    ['/Users/mikel/.ssh', '/Users/mikel'],
    ['/Users/mikel/.aws', '/Users/mikel'],
    ['/Users/mikel/.ask', '/Users/mikel'],
    ['/ws/.ssh', '/ws'],
    ['/ws/.ask', '/ws'],
    ['/ws', undefined],
    ['.', undefined],
    ['/ws', ''],
    ['', '/ws'],
    ['   ', '/ws'],
    ['C:/ws', '/ws'],
    ['/ws\\src', '/ws'],
    ['/ws\0/src', '/ws'],
    ['/ws\n/src', '/ws'],
  ])('rejects working directory %j in %j', (cwd, workspaceCwd) => {
    expect(isSafeReadOnlyWorkingDirectory(cwd, workspaceCwd)).toBe(false)
  })
})
