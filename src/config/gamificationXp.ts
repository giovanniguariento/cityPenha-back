/**
 * Shared XP config so feed/detail payloads and the gamification engine
 * advertise the same XP_PER_READ value.
 */
function envXp(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/** XP granted on first authenticated article read (`XP_PER_READ`, default 10). */
export function getXpPerRead(): number {
  return envXp('XP_PER_READ', 10);
}

export function getXpPerComment(): number {
  return envXp('XP_PER_COMMENT', 1);
}

export function getXpPerExperienceLike(): number {
  return envXp('XP_PER_EXPERIENCE_LIKE', 5);
}

export function getXpPerExperienceShare(): number {
  return envXp('XP_PER_EXPERIENCE_SHARE', 5);
}

export function getXpPerExperienceComment(): number {
  return envXp('XP_PER_EXPERIENCE_COMMENT', getXpPerComment());
}
