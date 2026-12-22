// Canonical skill name format. Leaf module to avoid the index↔archive cycle.
export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]{1,60}$/;

export function isValidSkillName(name: string): boolean {
  return SKILL_NAME_RE.test(name);
}

export function assertSkillName(name: string): void {
  if (!isValidSkillName(name)) throw new Error(`invalid skill name: ${name}`);
}
