import type { Point } from "./map";
import { EARTH_RADIUS } from "./route.ts";
import type { ProfilePoint, RoutePoint } from "./route.ts";
import { REFRACTION } from "./sight.ts";

/** The first look spreads over the whole day. The ones after it go where they can change the answer. */
const FIRST_LOOK = 256;
const NEXT_LOOK = 128;
const MAX_POINTS = 1_024;
export const EYE_HEIGHT = 1.7;
/** Nothing on Earth stands higher, so a ray above this meets no more ground. */
const HIGHEST_GROUND = 8_850;
const NEAREST = 30;
const FARTHEST = 250_000;
const FIRST_RAYS = 16;
const POINTS_PER_NEW_RAY = 10;
/** Two points this close along a ray leave no room for a ridge that matters. */
const FINE_ENOUGH = 1.005;
const MINUTE = 60_000;
const DAY = 86_400_000;
const SHORT_SPELL = 10 * MINUTE;
/** Shorter than this, sun or shade is noise in the terrain data. */
const FLICKER = 2 * MINUTE;
const RADIANS = Math.PI / 180;

/** Heights along the direction in which the sun stands at one moment. */
export type Ray = {
  time: number;
  azimuth: number;
  /** Where the upper edge of the sun appears, in degrees, bent by the air. */
  sun: number;
  samples: { distance: number; angle: number | null }[];
};
export type SunState = "sun" | "shade" | "unknown";
export type SunSpan = { from: number; to: number; state: SunState };
export type SunDay = { rays: Ray[]; spans: SunSpan[]; points: ProfilePoint[] };

/** Position of the sun's centre without air, after Meeus, Astronomical Algorithms, chapter 25. */
export function sunPosition(time: number, { latitude, longitude }: Point) {
  const days = time / DAY - 10_957.5;
  const t = days / 36_525;
  const anomaly = (357.52911 + 35_999.05029 * t) * RADIANS;
  const node = (125.04 - 1_934.136 * t) * RADIANS;
  const ecliptic = (280.46646 + 36_000.76983 * t
    + (1.914602 - .004817 * t) * Math.sin(anomaly) + (.019993 - .000101 * t) * Math.sin(2 * anomaly) + .000289 * Math.sin(3 * anomaly)
    - .00569 - .00478 * Math.sin(node)) * RADIANS;
  const tilt = (23.4392911 - .0130042 * t + .00256 * Math.cos(node)) * RADIANS;
  const declination = Math.asin(Math.sin(tilt) * Math.sin(ecliptic));
  const ascension = Math.atan2(Math.cos(tilt) * Math.sin(ecliptic), Math.cos(ecliptic));
  const sidereal = (280.46061837 + 360.98564736629 * days + longitude - .00478 * Math.sin(node) * Math.cos(tilt)) * RADIANS;
  const hour = sidereal - ascension;
  const north = latitude * RADIANS;
  const altitude = Math.asin(Math.sin(north) * Math.sin(declination) + Math.cos(north) * Math.cos(declination) * Math.cos(hour));
  const azimuth = Math.atan2(-Math.sin(hour), Math.tan(declination) * Math.cos(north) - Math.sin(north) * Math.cos(hour));
  return {
    altitude: altitude / RADIANS,
    azimuth: (azimuth / RADIANS + 360) % 360,
    /** Half the width of the sun's disc. */
    radius: .2666 * (1 + .0167 * Math.cos(anomaly)),
  };
}

/** The upper edge of the sun as seen through average air at this height above the sea. */
export function upperEdge(time: number, place: Point, ground: number) {
  const { altitude, azimuth, radius } = sunPosition(time, place);
  const edge = Math.max(-3, altitude + radius);
  const bend = 1.02 / 60 / Math.tan((edge + 10.3 / (edge + 5.11)) * RADIANS) * Math.exp(-Math.max(0, ground) / 8_400);
  return { azimuth, sun: altitude + radius + bend };
}

export function pointAt({ latitude, longitude }: Point, azimuth: number, distance: number): Point {
  const north = latitude * RADIANS;
  const angle = distance / EARTH_RADIUS;
  const sine = Math.sin(north) * Math.cos(angle) + Math.cos(north) * Math.sin(angle) * Math.cos(azimuth * RADIANS);
  const turn = Math.atan2(Math.sin(azimuth * RADIANS) * Math.sin(angle) * Math.cos(north), Math.cos(angle) - Math.sin(north) * sine);
  return {
    latitude: Number((Math.asin(sine) / RADIANS).toFixed(7)),
    longitude: Number((((longitude + turn / RADIANS + 540) % 360) - 180).toFixed(7)),
  };
}

const drop = (distance: number) => distance ** 2 * (1 - REFRACTION) / (2 * EARTH_RADIUS);

/** How high ground at this distance stands above the level line from the eye, in degrees. */
export function groundAngle(eye: number, height: number, distance: number) {
  return Math.atan((height - eye - drop(distance)) / distance) / RADIANS;
}

function heightAt(eye: number, angle: number, distance: number) {
  return eye + Math.tan(angle * RADIANS) * distance + drop(distance);
}

function reach(eye: number, sun: number) {
  let near = NEAREST;
  let far = FARTHEST;
  if (heightAt(eye, sun, far) < HIGHEST_GROUND) return far;
  while (far / near > 1.01) {
    const middle = Math.sqrt(near * far);
    if (heightAt(eye, sun, middle) > HIGHEST_GROUND) far = middle;
    else near = middle;
  }
  return far;
}

/** The hours around noon at the place in which the sun can be seen from this height. Empty in the polar night. */
export function daylight(day: string, place: Point, ground: number) {
  const noon = Date.parse(`${day}T12:00:00Z`) - place.longitude / 360 * DAY;
  const dip = Math.sqrt(2 * Math.max(0, ground + EYE_HEIGHT) * (1 - REFRACTION) / EARTH_RADIUS) / RADIANS;
  const up = (time: number) => upperEdge(time, place, ground).sun > -dip;
  const minutes = Array.from({ length: 1_441 }, (_, index) => noon + (index - 720) * MINUTE).filter(up);
  return minutes.length ? { from: minutes[0], to: minutes.at(-1)! } : undefined;
}

/** The ground that stands highest in the direction of the sun. */
export function highest({ samples }: Ray) {
  return samples.reduce((top, sample) => (sample.angle ?? -90) > (top.angle ?? -90) ? sample : top);
}

/** How far the ground stands above the sun. Negative when it is lower. */
export function margin(ray: Ray) {
  return (highest(ray).angle ?? -90) - ray.sun;
}

function stateOf(ray: Ray): SunState {
  if (margin(ray) >= 0) return "shade";
  return ray.samples.some(({ angle }) => angle === null) ? "unknown" : "sun";
}

function spread(from: number, to: number, count: number) {
  return Array.from({ length: count }, (_, index) => from * (to / from) ** (index / (count - 1)));
}

type Wish = { ray: Ray; distance: number };

/** Ground that rises this much per metre is assumed between two known points until it has been looked at. */
const HIDDEN_RISE = .5;
/** On top of that, a peak can stand out this far, or as far as the two points are apart. */
const HIDDEN_PEAK = 40;

/** Places between two known points where a ridge could still hide the sun. */
function openPlaces(ray: Ray, eye: number): (Wish & { possible: number })[] {
  if (margin(ray) >= 0) return [];
  return ray.samples.slice(1).flatMap((far, index) => {
    const near = ray.samples[index];
    if (near.angle === null || far.angle === null || far.distance / near.distance < FINE_ENOUGH) return [];
    const distance = Math.sqrt(near.distance * far.distance);
    const share = (distance - near.distance) / (far.distance - near.distance);
    const height = heightAt(eye, near.angle, near.distance) * (1 - share) + heightAt(eye, far.angle, far.distance) * share;
    const gap = far.distance - near.distance;
    const possible = groundAngle(eye, height + HIDDEN_RISE * gap + Math.min(HIDDEN_PEAK, gap), distance);
    return possible > ray.sun ? [{ ray, distance, possible: possible - ray.sun }] : [];
  });
}

/** Distances for a new ray: where the ground stood high in the directions beside it, and some in between. */
function distancesBetween(a: Ray, b: Ray, end: number) {
  const high = [a, b].flatMap(({ samples }) => samples.filter(({ angle }) => angle !== null)
    .sort((one, two) => two.angle! - one.angle!).slice(0, 4));
  const chosen = high.map(({ distance }) => distance).filter((distance) => distance < end);
  for (const distance of spread(NEAREST, end, Math.max(2, POINTS_PER_NEW_RAY - chosen.length))) chosen.push(distance);
  return chosen;
}

/** Finds when the sun stands clear of the ground around a place. Nothing when the place itself has no height. */
export async function readSun(
  place: Point, day: string,
  lookUp: (points: RoutePoint[]) => Promise<ProfilePoint[]>,
  limit = MAX_POINTS,
): Promise<SunDay | undefined> {
  const [own] = await lookUp([{ ...place, distance: 0, part: 0 }]);
  if (!own.height) return undefined;
  const ground = own.height.elevation;
  const eye = ground + EYE_HEIGHT;
  const points = [own];
  const hours = daylight(day, place, ground);
  if (!hours) return { rays: [], spans: [], points };
  const rays: Ray[] = [];

  const rayAt = (time: number): Ray => ({ time, ...upperEdge(time, place, ground), samples: [] });
  const look = async (wishes: Wish[]) => {
    const found = await lookUp(wishes.map(({ ray, distance }) => ({ ...pointAt(place, ray.azimuth, distance), distance, part: 0 })));
    found.forEach((point, index) => {
      const { ray, distance } = wishes[index];
      points.push(point);
      ray.samples.push({ distance, angle: point.height && groundAngle(eye, point.height.elevation, distance) });
      if (!rays.includes(ray)) rays.push(ray);
    });
    for (const ray of rays) ray.samples.sort((a, b) => a.distance - b.distance);
    rays.sort((a, b) => a.time - b.time);
  };

  await look(Array.from({ length: FIRST_RAYS }, (_, index) => rayAt(hours.from + (hours.to - hours.from) * index / (FIRST_RAYS - 1)))
    .flatMap((ray) => spread(NEAREST, reach(eye, ray.sun), FIRST_LOOK / FIRST_RAYS).map((distance) => ({ ray, distance }))));

  while (points.length + NEXT_LOOK <= limit + 1) {
    const wishes: Wish[] = [];
    const pairs = rays.slice(1).map((ray, index) => [rays[index], ray] as const)
      .sort(([a, b], [c, d]) => (d.time - c.time) - (b.time - a.time));
    const lookBetween = ([a, b]: readonly [Ray, Ray]) => {
      const ray = rayAt((a.time + b.time) / 2);
      for (const distance of distancesBetween(a, b, reach(eye, ray.sun))) wishes.push({ ray, distance });
    };
    pairs.filter(([a, b]) => stateOf(a) !== stateOf(b) && b.time - a.time > MINUTE).slice(0, 8).forEach(lookBetween);
    // The ridge that hides the sun at one moment is the first place to look at the next.
    for (const [a, b] of pairs) {
      const [dark, bright] = stateOf(a) === "shade" ? [a, b] : [b, a];
      if (stateOf(dark) !== "shade" || stateOf(bright) === "shade") continue;
      const { distance } = highest(dark);
      if (distance < reach(eye, bright.sun) && !bright.samples.some((sample) => Math.abs(sample.distance / distance - 1) < FINE_ENOUGH - 1)) wishes.push({ ray: bright, distance });
    }
    wishes.push(...rays.flatMap((ray) => openPlaces(ray, eye)).sort((a, b) => b.possible - a.possible));
    // Once all that is settled, the rest looks for short spells of sun or shade between two moments that are alike.
    if (!wishes.length) for (const pair of pairs.filter(([a, b]) => stateOf(a) === stateOf(b) && b.time - a.time > SHORT_SPELL)) {
      if (wishes.length >= NEXT_LOOK) break;
      lookBetween(pair);
    }
    if (!wishes.length) break;
    await look(wishes.slice(0, NEXT_LOOK));
  }
  return { rays, spans: spansOf(rays, hours), points };
}

function spansOf(rays: Ray[], hours: { from: number; to: number }) {
  const spans: SunSpan[] = [];
  rays.forEach((ray, index) => {
    const state = stateOf(ray);
    if (spans.at(-1)?.state === state) return;
    const before = rays[index - 1];
    const [a, b] = [before ? margin(before) : 0, margin(ray)];
    const share = a * b < 0 ? a / (a - b) : .5;
    const from = before ? before.time + (ray.time - before.time) * share : hours.from;
    if (before) spans.at(-1)!.to = from;
    spans.push({ from, to: hours.to, state });
  });
  const lasting: SunSpan[] = [];
  for (const span of spans) {
    const last = lasting.at(-1);
    if (last && (last.state === span.state || span.to - span.from < FLICKER)) last.to = span.to;
    else if (last && last.to - last.from < FLICKER) lasting[lasting.length - 1] = { ...span, from: last.from };
    else lasting.push(span);
  }
  return lasting;
}
