import { join, resolve } from 'node:path'
import {
  defaultInvocationName,
  resolveConfigPath,
  type SupportedLocale,
} from '@any-agent-alexa/core'
import type { SkillPackageSettings } from '@any-agent-alexa/alexa-skill'

function formatSkillDeployCommand(configPath?: string): string {
  if (
    configPath === undefined ||
    resolve(configPath) === resolve(resolveConfigPath())
  ) {
    return 'aata skill deploy'
  }
  const quoted = /^[A-Za-z0-9_./:@%+=,-]+$/.test(configPath)
    ? configPath
    : `'${configPath.replaceAll("'", "'\\''")}'`
  return `aata --config ${quoted} skill deploy`
}

function invocation(
  settings: SkillPackageSettings,
  locale: SupportedLocale,
): string {
  return settings.invocationNames[locale] ?? defaultInvocationName(locale)
}

function phraseFor(locale: SupportedLocale, invocationName: string): string {
  return locale === 'en-US'
    ? `"Alexa, open ${invocationName}"`
    : `"Alexa, abre ${invocationName}"`
}

export function initialConsoleInstructions(
  settings: SkillPackageSettings,
  skillPackagePath: string,
): string[] {
  const lines = [
    'NEXT STEPS — MANUAL ALEXA SKILL SETUP',
    '',
    'AATA has generated local files only. It has not created or updated a skill in',
    'your Amazon account.',
    '',
    '1. Open Alexa Developer Console:',
    '   https://developer.amazon.com/alexa/console/ask',
    '',
    '2. Choose Create Skill and configure:',
    '   - Model: Custom',
    '   - Hosting: Provision your own',
    `   - Primary locale: ${settings.defaultLocale}`,
    '',
    '3. For each enabled locale below:',
    '   - Add/select the locale in Language Settings.',
    '   - Open CUSTOM → Interaction Model → JSON Editor.',
    '   - Paste the contents of the listed file.',
    '   - Choose Save Model, then Build Model.',
    '',
  ]
  for (const locale of settings.enabledLocales) {
    lines.push(`   ${locale} / invocation "${invocation(settings, locale)}":`)
    lines.push(
      `   ${join(skillPackagePath, 'interactionModels', 'custom', `${locale}.json`)}`,
    )
    lines.push('')
  }
  lines.push(
    '   The JSON already contains your invocation name; you do not need to enter it',
    '   separately.',
    '',
    '4. Open Build → Endpoint → HTTPS and enter:',
    settings.endpointUrl !== undefined
      ? `   ${settings.endpointUrl}`
      : '   Replace https://REPLACE_WITH_YOUR_TUNNEL_URL/alexa in skill.json with your',
    ...(settings.endpointUrl !== undefined
      ? []
      : ['   public HTTPS URL ending in /alexa.']),
    '',
    '   Select the certificate option matching your trusted/wildcard tunnel',
    '   certificate.',
    '',
    '5. Keep the generated package at:',
    `   ${skillPackagePath}`,
    '',
    '6. When these steps are complete, run:',
    '   aata setup --resume',
  )
  return lines
}

export interface FinalStartInstructionsOptions {
  amazonMode?: 'deploy' | 'manual'
  configPath?: string
}

export function finalStartInstructions(
  settings: SkillPackageSettings,
  publicPort: number,
  options: FinalStartInstructionsOptions = {},
): string[] {
  const amazonMode = options.amazonMode ?? 'manual'
  const lines = [
    ...(settings.endpointUrl === undefined
      ? [
          'Endpoint: no public HTTPS /alexa endpoint is configured yet.',
          "Run 'aata setup' and set the Endpoint section before testing the Echo.",
          '',
        ]
      : []),
    'AATA is configured locally.',
    '',
    '1. Start the bridge:',
    '   aata start',
    '',
    '2. In a separate terminal, expose only the webhook. For example:',
    `   tailscale funnel ${String(publicPort)}`,
    '',
    '   Cloudflare alternative:',
    `   cloudflared tunnel --url http://127.0.0.1:${String(publicPort)}`,
    '',
    '3. Keep the local admin API private; do not expose port 3457.',
    '',
    ...(amazonMode === 'deploy'
      ? [
          '4. Test in the simulator or on an Echo registered to the same Amazon developer',
          '   account:',
        ]
      : [
          '4. In Alexa Developer Console, open Test and select Development.',
          '',
          '5. Test in the simulator or on an Echo registered to the same Amazon developer',
          '   account:',
        ]),
  ]
  for (const locale of settings.enabledLocales) {
    lines.push(`   ${phraseFor(locale, invocation(settings, locale))}`)
  }
  lines.push(
    '',
    amazonMode === 'deploy'
      ? `If the model or endpoint changes later, run '${formatSkillDeployCommand(options.configPath)}' before testing.`
      : 'If the model or endpoint changed, save/build the model again before testing.',
    "If the bridge is already running, restart 'aata start' for the changes to take effect.",
  )
  return lines
}

export function manualAlexaUpdateReminder(): string[] {
  return [
    'The local skill package was updated.',
    "Run 'aata skill deploy' to sync Amazon automatically via ask-cli.",
    'Manual fallback: in Alexa Developer Console, open the affected locale(s), paste',
    'the updated JSON in CUSTOM → Interaction Model → JSON Editor, then choose Save',
    "Model and Build Model. Restart 'aata start' for the changes to take effect.",
  ]
}
