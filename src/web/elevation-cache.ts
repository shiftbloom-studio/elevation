export type Elevation = {
  elevation: number;
  unit: "m";
  resolution: number;
  dataset: string;
  verticalDatum: string;
  sourceId?: string;
};

const storageKey = "elevation.lookup-cache.v1";
const entryLimit = 64;
const lifetimeMs = 24 * 60 * 60 * 1_000;

type Entry = { query: string; expiresAt: number; value: Elevation };
type Cache = { generation: string; entries: Entry[] };

let memory: Cache | undefined;

export function elevationGeneration(headers: Headers) {
  const generation = headers.get("X-Elevation-Generation");
  return generation && /^[a-f0-9]{64}$/.test(generation) ? generation : null;
}

export function isElevation(value: unknown): value is Elevation {
  if (typeof value !== "object" || value === null) return false;
  const { elevation, unit, resolution, dataset, verticalDatum } = value as Partial<Elevation>;
  return typeof elevation === "number" && Number.isFinite(elevation) && unit === "m"
    && typeof resolution === "number" && Number.isFinite(resolution)
    && typeof dataset === "string" && typeof verticalDatum === "string";
}

function readCache(): Cache | undefined {
  if (memory) return memory;

  try {
    const saved: Partial<Cache> | null = JSON.parse(localStorage.getItem(storageKey) ?? "null");
    if (typeof saved?.generation === "string" && Array.isArray(saved.entries)) {
      memory = {
        generation: saved.generation,
        entries: saved.entries.slice(0, entryLimit).filter((entry) => entry && typeof entry.query === "string"
          && Number.isFinite(entry.expiresAt) && isElevation(entry.value)),
      };
    }
  } catch {
    // Blocked or corrupt browser storage does not prevent an elevation lookup.
  }
  return memory;
}

export function getSavedElevation(query: string) {
  const cache = readCache();
  const entry = cache?.entries.find((candidate) => candidate.query === query && candidate.expiresAt > Date.now());
  if (cache && entry) return { generation: cache.generation, value: entry.value };
}

export function saveElevation(query: string, generation: string, value: Elevation) {
  const previous = readCache();
  const now = Date.now();
  const entries = previous?.generation === generation
    ? previous.entries.filter((entry) => entry.query !== query && entry.expiresAt > now)
    : [];
  entries.unshift({ query, expiresAt: now + lifetimeMs, value });
  memory = { generation, entries: entries.slice(0, entryLimit) };
  try {
    localStorage.setItem(storageKey, JSON.stringify(memory));
  } catch {
    // Keep caching in memory when persistent storage is unavailable or full.
  }
}
