import { z } from "zod";

const LEGACY_PAUSE_KEY = "pauseOnWriteInConfirmMode";
const LEGACY_PAUSE_MESSAGE =
  "pauseOnWriteInConfirmMode was removed; rename it to requireMidRunPin.";

type LegacyPauseGuard<T extends z.ZodTypeAny> = z.ZodPipeline<
  z.ZodType<z.input<T>, z.ZodTypeDef, z.input<T>>,
  T
>;

/**
 * Rejects the removed `pauseOnWriteInConfirmMode` key before validating the
 * driver config. Zod objects strip unknown keys by default, so without this
 * guard an old config would parse successfully with the mid-run PIN disabled.
 *
 * The guard keeps the base schema's input type: `z.input` remains the config
 * object shape instead of widening to `unknown`.
 */
export function rejectLegacyPauseOnWriteKey<T extends z.ZodTypeAny>(
  schema: T
): LegacyPauseGuard<T> {
  return z
    .custom<z.input<T>>(
      (value) =>
        value === null ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        !Object.hasOwn(value, LEGACY_PAUSE_KEY),
      { message: LEGACY_PAUSE_MESSAGE }
    )
    .pipe(schema);
}
