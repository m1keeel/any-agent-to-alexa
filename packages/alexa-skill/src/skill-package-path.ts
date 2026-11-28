import { fileURLToPath } from "node:url";

/** Absolute path to the bundled ASK CLI v2 `skill-package/` templates. */
export function getSkillPackageDir(): string {
  return fileURLToPath(new URL("../skill-package", import.meta.url));
}
