import { fileURLToPath } from 'node:url'

export function getSkillPackageDir(): string {
  return fileURLToPath(new URL('../skill-package', import.meta.url))
}
