import { z } from "zod";

const LEGACY_PAUSE_KEY = "pauseOnWriteInConfirmMode";
const LEGACY_PAUSE_MESSAGE =
  "pauseOnWriteInConfirmMode was removed; rename it to requireMidRunPin.";

/**
 * Rejects the removed `pauseOnWriteInConfirmMode` key before validating the
 * driver config. Zod objects strip unknown keys by default, so without this
 * guard an old config would parse successfully with the mid-run PIN disabled.
 */
export function rejectLegacyPauseOnWriteKey<T extends z.ZodTypeAny>(schema: T) {
  return z
    .unknown()
    .superRefine((value, ctx) => {
      if (
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        Object.hasOwn(value, LEGACY_PAUSE_KEY)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [LEGACY_PAUSE_KEY],
          message: LEGACY_PAUSE_MESSAGE,
        });
      }
    })
    .pipe(schema);
}
