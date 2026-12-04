import { z } from "zod";
import type { SupportedLocale } from "../contracts/index.js";
import type { BridgeConfig } from "./index.js";

/**
 * Supported Alexa locales. The CLI only enables/disables these locales; it
 * never creates new translations or arbitrary locale identifiers.
 */
export const SUPPORTED_LOCALES = ["es-ES", "es-MX", "es-US", "en-US"] as const;

export const SupportedLocaleSchema = z.enum(SUPPORTED_LOCALES);

export const DEFAULT_INVOCATION_NAMES: Readonly<Record<SupportedLocale, string>> = {
  "es-ES": "mi agente",
  "es-MX": "mi agente",
  "es-US": "mi agente",
  "en-US": "my agent",
};

/**
 * Conservative subset of Amazon's invocation-name rules. The CLI deliberately
 * rejects edge cases rather than trying to certify every Amazon exception.
 *
 * https://developer.amazon.com/en-US/docs/alexa/custom-skills/choose-the-invocation-name-for-a-custom-skill.html
 */
const RESERVED_WORDS = new Set([
  "alexa",
  "amazon",
  "echo",
  "skill",
  "app",
  "aplicación",
  "aplicacion",
]);

const TWO_WORD_ARTICLE_OR_PREPOSITION = new Set([
  "the",
  "a",
  "an",
  "el",
  "la",
  "los",
  "las",
  "un",
  "una",
  "unos",
  "unas",
  "al",
  "de",
  "del",
  "en",
  "para",
  "por",
  "con",
  "to",
  "for",
  "from",
  "in",
  "on",
  "of",
  "by",
  "with",
]);

const WORD_PATTERN = /^[\p{Ll}]+(?:'[\p{Ll}]+)?$/u;
const POSSESSIVE_PATTERN = /^[\p{Ll}]+'s$/u;

export function normalizeInvocationName(input: string): string {
  return input.trim().replace(/\s+/gu, " ").toLowerCase();
}

function baseWord(word: string): string {
  const apostrophe = word.indexOf("'");
  return apostrophe === -1 ? word : word.slice(0, apostrophe);
}

/**
 * Validates the locale-independent portion of an invocation name. The
 * locale-specific apostrophe rule is checked by
 * `validateInvocationNameForLocale`.
 */
export function validateInvocationName(
  input: string,
  ctx: z.RefinementCtx,
  path: Array<string | number> = []
): void {
  const normalized = normalizeInvocationName(input);
  if (normalized.length < 3 || normalized.length > 50) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path,
      message: "Invocation names must be between 3 and 50 characters.",
    });
    return;
  }

  const words = normalized.split(" ");
  if (words.length < 2 || words.length > 6) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path,
      message:
        'Invocation names must contain 2 to 6 words using lowercase letters and spaces; "my coding agent" is a valid example.',
    });
    return;
  }

  for (const word of words) {
    if (word === "" || !WORD_PATTERN.test(word)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path,
        message:
          'Invocation names may only use lowercase letters and single spaces (apostrophes are only allowed in en-US possessives); "my coding agent" is a valid example.',
      });
      return;
    }
    if (RESERVED_WORDS.has(baseWord(word))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path,
        message:
          'Invocation names must not contain reserved wake words such as "alexa", "amazon", "echo", "skill" or "app".',
      });
      return;
    }
  }

  if (words.length === 2) {
    const banned = words.find((word) => TWO_WORD_ARTICLE_OR_PREPOSITION.has(word));
    if (banned !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path,
        message:
          'Two-word invocation names must not use an article or preposition ("the", "a", "de", "para", etc.).',
      });
    }
  }
}

export function validateInvocationNameForLocale(
  value: string,
  locale: SupportedLocale,
  ctx: z.RefinementCtx,
  path: Array<string | number> = []
): void {
  const normalized = normalizeInvocationName(value);
  const words = normalized.split(" ");
  for (const word of words) {
    if (!word.includes("'")) {
      continue;
    }
    if (locale !== "en-US") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path,
        message: "Apostrophes are only allowed in English possessive words for en-US.",
      });
      return;
    }
    if (!POSSESSIVE_PATTERN.test(word)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path,
        message: 'English invocation names may only use an apostrophe in a possessive such as "dog\'s".',
      });
      return;
    }
  }
}

export const InvocationNameSchema = z
  .string()
  .transform((value) => normalizeInvocationName(value))
  .pipe(
    z
      .string()
      .min(3)
      .max(50)
      .superRefine((value, ctx) => {
        validateInvocationName(value, ctx);
      })
  );

export const SupportedLocaleListSchema = z
  .array(SupportedLocaleSchema)
  .min(1)
  .refine((locales) => new Set(locales).size === locales.length, {
    message: "enabledLocales must not contain duplicates",
  });

export const InvocationNamesSchema = z
  .object({
    "es-ES": InvocationNameSchema.optional(),
    "es-MX": InvocationNameSchema.optional(),
    "es-US": InvocationNameSchema.optional(),
    "en-US": InvocationNameSchema.optional(),
  })
  .default({})
  .superRefine((names, ctx) => {
    for (const [locale, value] of Object.entries(names)) {
      if (value === undefined) {
        continue;
      }
      validateInvocationNameForLocale(
        value,
        locale as SupportedLocale,
        ctx,
        [locale]
      );
    }
  });

export const AlexaEndpointUrlSchema = z
  .string()
  .url()
  .superRefine((value, ctx) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "endpointUrl must be a valid HTTPS URL ending in /alexa",
      });
      return;
    }
    if (
      url.protocol !== "https:" ||
      url.username !== "" ||
      url.password !== "" ||
      url.search !== "" ||
      url.hash !== "" ||
      url.pathname.replace(/\/$/, "") !== "/alexa"
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "endpointUrl must be an HTTPS URL ending in /alexa, without credentials, query, or fragment",
      });
    }
  });

export function defaultInvocationName(locale: SupportedLocale): string {
  return DEFAULT_INVOCATION_NAMES[locale];
}

export function enabledLocalesOf(config: BridgeConfig): SupportedLocale[] {
  return config.alexa.enabledLocales ?? [config.alexa.defaultLocale];
}

export function invocationNameOf(config: BridgeConfig, locale: SupportedLocale): string {
  if (!enabledLocalesOf(config).includes(locale)) {
    return defaultInvocationName(locale);
  }
  return config.alexa.invocationNames[locale] ?? defaultInvocationName(locale);
}
