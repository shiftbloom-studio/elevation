import { RouteError } from "./route";
import type { Height, ProfilePoint, RoutePoint } from "./route";

const BATCH = 32;
const PARALLEL = 4;

function pause(seconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(resolve, seconds * 1_000);
    signal.addEventListener("abort", () => { window.clearTimeout(timer); reject(signal.reason); }, { once: true });
  });
}

/** Asks for all heights in batches. The number of points must fit the public rate limit. */
export async function lookUpHeights(
  points: RoutePoint[], signal: AbortSignal, say: (message: string) => void,
  progress = (done: number) => done ? `Looking up heights: ${done} of ${points.length}…` : `Looking up ${points.length} heights…`,
) {
  const batches = Array.from({ length: Math.ceil(points.length / BATCH) }, (_, index) => index * BATCH);
  const heights: (Height | null)[] = Array(points.length).fill(null);
  let done = 0;
  let next = 0;
  say(progress(0));

  const work = async () => {
    while (next < batches.length) {
      const start = batches[next];
      next += 1;
      const batch = points.slice(start, start + BATCH);
      const body = JSON.stringify({ locations: batch.map(({ latitude, longitude }) => ({ latitude, longitude })) });
      for (let attempt = 0; ; attempt += 1) {
        const response = await fetch("/api/elevation", {
          method: "POST", headers: { "Content-Type": "application/json" }, body,
          signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
        });
        if (response.status === 429 && attempt < 2) {
          const wait = Math.min(20, Math.max(1, Number(response.headers.get("Retry-After")) || 10));
          say(`Too many requests at once. Continuing in ${wait} seconds…`);
          await pause(wait, signal);
          continue;
        }
        if (response.status === 429) throw new RouteError("Too many requests. Wait a moment and try again.");
        if (response.status === 503) throw new RouteError("The elevation dataset is currently unavailable.");
        if (!response.ok) throw new Error(`Lookup failed with ${response.status}`);
        const { results } = await response.json() as { results: (Partial<Height> & { error?: { code?: string } })[] };
        if (results.length !== batch.length) throw new Error("Incomplete batch");
        results.forEach((result, index) => {
          if (result.error?.code === "NO_DATA") return;
          if (typeof result.elevation !== "number" || !Number.isFinite(result.elevation)) throw new Error("Unreadable height");
          heights[start + index] = result as Height;
        });
        break;
      }
      done += batch.length;
      say(progress(done));
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, batches.length) }, work));
  return points.map((point, index): ProfilePoint => ({ ...point, height: heights[index] }));
}
