import { message } from "./messages.js";

export type ToolCategory =
  | "terminal"
  | "read"
  | "edit"
  | "search"
  | "web"
  | "think"
  | "other";

export interface ToolProgressInput {
  locale: string;
  agentDisplayName: string;
  toolName?: string | null | undefined;
  progressSummary?: string | null | undefined;
  toolCallCount: number;
}

interface CategoryRule {
  category: Exclude<ToolCategory, "other">;
  pattern: RegExp;
  key:
    | "progressTerminal"
    | "progressRead"
    | "progressEdit"
    | "progressSearch"
    | "progressWeb"
    | "progressThink";
}

/**
 * Ordered classification rules. The first matching category wins, mirroring
 * the Phase 2 specification's precedence.
 */
const CATEGORY_RULES: readonly CategoryRule[] = [
  {
    category: "terminal",
    key: "progressTerminal",
    pattern:
      /(?:^|[^a-z0-9])(?:bash|sh|zsh|cmd|exec\w*|terminal|command\w*|shell|run\w*)(?:[^a-z0-9]|$)/i,
  },
  {
    category: "read",
    key: "progressRead",
    pattern: /(?:^|[^a-z0-9])(?:read\w*|cat|view\w*|open\w*|file_read)(?:[^a-z0-9]|$)/i,
  },
  {
    category: "edit",
    key: "progressEdit",
    pattern:
      /(?:^|[^a-z0-9])(?:writ\w*|edit\w*|patch\w*|replace\w*|creat\w*|delet\w*|apply_diff)(?:[^a-z0-9]|$)/i,
  },
  {
    category: "search",
    key: "progressSearch",
    pattern:
      /(?:^|[^a-z0-9])(?:grep\w*|glob\w*|search\w*|find\w*|ls|list\w*|ripgrep)(?:[^a-z0-9]|$)/i,
  },
  {
    category: "web",
    key: "progressWeb",
    pattern:
      /(?:^|[^a-z0-9])(?:fetch\w*|webfetch|websearch|http|curl|browser)(?:[^a-z0-9]|$)/i,
  },
  {
    category: "think",
    key: "progressThink",
    pattern: /(?:^|[^a-z0-9])(?:think\w*|plan\w*|reason\w*|todo)(?:[^a-z0-9]|$)/i,
  },
];

export function classifyToolCategory(
  toolName?: string | null,
  progressSummary?: string | null
): ToolCategory {
  const combined = `${toolName ?? ""} ${progressSummary ?? ""}`.trim();
  if (combined === "") {
    return "other";
  }
  for (const rule of CATEGORY_RULES) {
    if (rule.pattern.test(combined)) {
      return rule.category;
    }
  }
  return "other";
}

/** Keeps only a short, speakable tool label for the generic template. */
function cleanToolLabel(toolName?: string | null, progressSummary?: string | null): string {
  const source = (toolName ?? progressSummary ?? "").trim();
  if (source === "") {
    return "tool";
  }
  const cleaned = source
    .replace(/[^\p{L}\p{N}\s._-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40)
    .trim();
  return cleaned === "" ? "tool" : cleaned;
}

/**
 * Builds deterministic, localized natural-speech progress narration for a
 * running job. It never speaks raw English driver strings: recognized tools
 * map to localized phrases and unknown tools become a short generic label.
 */
export function formatToolProgressSpeech(options: ToolProgressInput): string {
  const { locale, agentDisplayName } = options;
  const category = classifyToolCategory(options.toolName, options.progressSummary);
  const rule = CATEGORY_RULES.find((candidate) => candidate.category === category);

  let speech: string;
  if (rule !== undefined) {
    speech = message(locale, rule.key, { agent: agentDisplayName });
  } else {
    speech = message(locale, "progressGeneric", {
      agent: agentDisplayName,
      tool: cleanToolLabel(options.toolName, options.progressSummary),
    });
  }

  const count = Number.isFinite(options.toolCallCount)
    ? Math.max(0, Math.trunc(options.toolCallCount))
    : 0;
  if (count > 1) {
    speech += message(locale, "progressStepsSuffix", { count: String(count) });
  }
  return speech;
}
