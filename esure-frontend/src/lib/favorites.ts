export const MAX_FAVORITES = 100;
const MAX_FAVORITE_CANDIDATES = 1000;

const scenarioIdPattern = /^[a-z][a-z0-9-]{0,63}$/;

export function parseFavoriteIds(stored: string | null): Set<string> {
  if (!stored) return new Set();

  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return new Set();
  }
  if (!Array.isArray(parsed)) return new Set();

  const favorites = new Set<string>();
  for (const candidate of parsed.slice(0, MAX_FAVORITE_CANDIDATES)) {
    if (typeof candidate === "string" && scenarioIdPattern.test(candidate)) {
      favorites.add(candidate);
      if (favorites.size === MAX_FAVORITES) break;
    }
  }
  return favorites;
}
