import type { Point } from "./map";
import { EARTH_RADIUS, MAX_SAMPLES, MIN_SPACING, RouteError, distanceBetween } from "./route.ts";
import type { ProfilePoint, RoutePoint, Run } from "./route.ts";

/** Share of the Earth's curve that light follows in average air, the usual value in surveying. */
export const REFRACTION = .13;
/** Two summits of Everest's height lose sight of each other well before this. */
const MAX_DISTANCE = 1_000_000;
const RADIANS = Math.PI / 180;

export type Sight = {
  clear: boolean;
  /** The sight line at every point, in the height system of the ground. */
  line: number[];
  /** Where the ground stands highest against the line, and how far the line passes above it. Negative when blocked. */
  tightest: number;
  clearance: number;
};

/** How far the ground curves up into a straight line, at distances a and b from its two ends. */
export function curveRise(a: number, b: number) {
  return a * b * (1 - REFRACTION) / (2 * EARTH_RADIUS);
}

/** Points along the shortest way over the globe, which is where the line of sight runs. */
export function sampleSight(a: Point, b: Point): RoutePoint[] {
  // Always sampled in the same direction, so that swapping the points reads the same ground.
  if (a.latitude > b.latitude || (a.latitude === b.latitude && a.longitude > b.longitude)) {
    const samples = sampleSight(b, a);
    const total = samples.at(-1)!.distance;
    return samples.reverse().map((sample) => ({ ...sample, distance: total - sample.distance }));
  }

  const total = distanceBetween(a, b);
  if (total < 2 * MIN_SPACING) throw new RouteError("A and B are the same place. Set them further apart.");
  if (total > MAX_DISTANCE) throw new RouteError("A and B are more than 1,000 km apart. The curve of the Earth hides anything that far away.");
  const pieces = Math.min(MAX_SAMPLES - 1, Math.max(2, Math.ceil(total / MIN_SPACING)));
  const angle = total / EARTH_RADIUS;
  const vector = ({ latitude, longitude }: Point) => [
    Math.cos(latitude * RADIANS) * Math.cos(longitude * RADIANS),
    Math.cos(latitude * RADIANS) * Math.sin(longitude * RADIANS),
    Math.sin(latitude * RADIANS),
  ];
  const from = vector(a);
  const to = vector(b);
  return Array.from({ length: pieces + 1 }, (_, index) => {
    const distance = total * index / pieces;
    if (index === 0) return { ...a, distance, part: 0 };
    if (index === pieces) return { ...b, distance, part: 0 };
    const near = Math.sin(angle * (1 - index / pieces));
    const far = Math.sin(angle * index / pieces);
    const [x, y, z] = from.map((value, axis) => value * near + to[axis] * far);
    return {
      latitude: Number((Math.atan2(z, Math.hypot(x, y)) / RADIANS).toFixed(7)),
      longitude: Number((Math.atan2(y, x) / RADIANS).toFixed(7)),
      distance,
      part: 0,
    };
  });
}

/** Heights are above the ground. Returns nothing when a data gap or a change of height system leaves no answer. */
export function checkSight(points: ProfilePoint[], runs: Run[], heightA: number, heightB: number): Sight | undefined {
  if (runs.length !== 1 || runs[0].system === null) return undefined;
  const ground = points.map(({ height }) => height!.elevation);
  const last = points.length - 1;
  const total = points[last].distance;
  const a = ground[0] + heightA;
  const b = ground[last] + heightB;
  const line = points.map(({ distance }) => (a * (total - distance) + b * distance) / total - curveRise(distance, total - distance));
  let tightest = 1;
  for (let index = 2; index < last; index += 1) {
    if (line[index] - ground[index] < line[tightest] - ground[tightest]) tightest = index;
  }
  const clearance = line[tightest] - ground[tightest];
  return { clear: clearance >= 0, line, tightest, clearance };
}
