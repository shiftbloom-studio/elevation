import type { Point } from "./map";

/** Eight requests of 32 points stay within the public rate limit of the API. */
export const MAX_SAMPLES = 256;
const MAX_CORNERS = MAX_SAMPLES / 2;
export const MIN_SPACING = 1;
/** Recorders split a track at every pause. A hop this short is the same track. */
const PAUSE_HOP = 50;
const CHUNK = 10_000;
/** Two and a half times around the Earth. Anything longer is a broken file. */
const MAX_LENGTH = 100_000_000;
export const EARTH_RADIUS = 6_371_008.8;
const RADIANS = Math.PI / 180;

export class RouteError extends Error {}

export type RoutePoint = Point & { distance: number; part: number };
export type Height = {
  elevation: number;
  resolution: number;
  dataset: string;
  verticalDatum: string;
  sourceId?: string;
};
export type ProfilePoint = RoutePoint & { height: Height | null };
/** Neighbouring points in one height system, or one stretch without data. Indexes are inclusive. */
export type Run = { from: number; to: number; system: string | null; part: number };

export function distanceBetween(a: Point, b: Point) {
  const sinLatitude = Math.sin((b.latitude - a.latitude) * RADIANS / 2);
  const sinLongitude = Math.sin((b.longitude - a.longitude) * RADIANS / 2);
  const h = sinLatitude ** 2 + Math.cos(a.latitude * RADIANS) * Math.cos(b.latitude * RADIANS) * sinLongitude ** 2;
  return 2 * EARTH_RADIUS * Math.asin(Math.min(1, Math.sqrt(h)));
}

function wrapLongitude(longitude: number) {
  return longitude > 180 ? longitude - 360 : longitude < -180 ? longitude + 360 : longitude;
}

/** Longitudes that run on past 180°, so that a drawn route crosses the date line the short way. */
export function continuousLongitudes(points: Point[]) {
  let previous = points[0]?.longitude ?? 0;
  return points.map(({ longitude }) => {
    previous = longitude + Math.round((previous - longitude) / 360) * 360;
    return previous;
  });
}

function mercator(latitude: number) {
  return Math.asinh(Math.tan(Math.max(-89.9, Math.min(89.9, latitude)) * RADIANS));
}

/** Follows the straight line on the map, crossing the 180° meridian the short way. */
function between(a: Point, b: Point, share: number, long: boolean): Point {
  if (share <= 0) return a;
  if (share >= 1) return b;
  const turn = wrapLongitude(b.longitude - a.longitude);
  const latitude = long
    ? Math.atan(Math.sinh(mercator(a.latitude) + (mercator(b.latitude) - mercator(a.latitude)) * share)) / RADIANS
    : a.latitude + (b.latitude - a.latitude) * share;
  return { latitude, longitude: wrapLongitude(a.longitude + turn * share) };
}

function joinParts(lines: Point[][]) {
  const parts: Point[][] = [];
  for (const line of lines) {
    const points = line.filter((point, index) => index === 0 || distanceBetween(line[index - 1], point) > 0);
    const previous = parts.at(-1);
    if (previous && points.length && distanceBetween(previous.at(-1)!, points[0]) <= PAUSE_HOP) {
      const repeated = distanceBetween(previous.at(-1)!, points[0]) === 0;
      for (const point of repeated ? points.slice(1) : points) previous.push(point);
    } else if (points.length) {
      parts.push(points);
    }
  }
  return parts.filter((points) => points.length > 1);
}

type Vertex = Point & { distance: number };

function measure(points: Point[], start: number) {
  let distance = start;
  const vertices: Vertex[] = [{ ...points[0], distance }];
  const corners = [distance];
  for (let index = 1; index < points.length; index += 1) {
    const from = points[index - 1];
    const to = points[index];
    const pieces = Math.ceil(distanceBetween(from, to) / CHUNK);
    let last = from;
    for (let piece = 1; piece <= pieces; piece += 1) {
      const next = between(from, to, piece / pieces, pieces > 1);
      distance += distanceBetween(last, next);
      vertices.push({ ...next, distance });
      last = next;
    }
    corners.push(distance);
  }
  return { vertices, corners, end: distance };
}

/** Spreads at most MAX_SAMPLES points along the route. Its ends, and its corners when there are few, are always kept. */
export function sampleRoute(lines: Point[][]): RoutePoint[] {
  const joined = joinParts(lines);
  let direct = 0;
  for (const points of joined) {
    for (let index = 1; index < points.length; index += 1) direct += distanceBetween(points[index - 1], points[index]);
  }
  if (direct > MAX_LENGTH) throw new RouteError("This route is longer than 100,000 km. Check the file for wrong coordinates.");

  let total = 0;
  const parts = joined.map((points) => {
    const part = measure(points, total);
    total = part.end;
    return part;
  });
  if (!parts.length) throw new RouteError("The route needs two different points.");
  if (parts.length * 2 > MAX_CORNERS) {
    throw new RouteError(`This track is split into ${parts.length} separate parts. The profile takes up to ${MAX_CORNERS / 2}.`);
  }

  const keepCorners = parts.reduce((sum, { corners }) => sum + corners.length, 0) <= MAX_CORNERS;
  const stops = parts.map(({ corners }) => keepCorners ? corners : [corners[0], corners.at(-1)!]);
  const spacing = Math.max(MIN_SPACING, total / (MAX_SAMPLES - stops.flat().length));

  return parts.flatMap(({ vertices }, part) => {
    let cursor = 1;
    const at = (distance: number): RoutePoint => {
      while (cursor < vertices.length - 1 && vertices[cursor].distance < distance) cursor += 1;
      const from = vertices[cursor - 1];
      const to = vertices[cursor];
      const point = between(from, to, (distance - from.distance) / (to.distance - from.distance), false);
      return {
        latitude: Number(point.latitude.toFixed(7)),
        longitude: Number(point.longitude.toFixed(7)),
        distance,
        part,
      };
    };
    const samples = [at(stops[part][0])];
    for (let stop = 1; stop < stops[part].length; stop += 1) {
      const from = stops[part][stop - 1];
      const length = stops[part][stop] - from;
      const pieces = Math.max(1, Math.ceil(length / spacing - 1e-6));
      for (let piece = 1; piece <= pieces; piece += 1) samples.push(at(from + length * piece / pieces));
    }
    return samples;
  });
}

/** An unnamed reference is only known to be the same within one source. */
export function heightSystem({ verticalDatum, sourceId, dataset }: Height) {
  return verticalDatum === "source-defined" ? `source-defined:${sourceId ?? dataset}` : verticalDatum;
}

export function splitRuns(points: ProfilePoint[]) {
  const runs: Run[] = [];
  points.forEach(({ height, part }, index) => {
    const system = height && heightSystem(height);
    const last = runs.at(-1);
    if (last && last.system === system && last.part === part) last.to = index;
    else runs.push({ from: index, to: index, system, part });
  });
  return runs;
}

/** Adds up height changes inside each run. A step between two runs is never counted. */
export function summarize(points: ProfilePoint[], runs: Run[]) {
  let climb = 0;
  let descent = 0;
  let lowest = Infinity;
  let highest = -Infinity;
  for (const { from, to, system } of runs) {
    if (system === null) continue;
    for (let index = from; index <= to; index += 1) {
      const { elevation } = points[index].height!;
      lowest = Math.min(lowest, elevation);
      highest = Math.max(highest, elevation);
      if (index === from) continue;
      const change = elevation - points[index - 1].height!.elevation;
      if (change > 0) climb += change;
      else descent -= change;
    }
  }
  return { distance: points.at(-1)!.distance, climb, descent, lowest, highest };
}

export function profileCsv(points: ProfilePoint[]) {
  const cell = (value: string | number) => /[",\r\n]/.test(String(value)) ? `"${String(value).replaceAll('"', '""')}"` : String(value);
  const rows = points.map(({ distance, latitude, longitude, part, height }) => [
    distance.toFixed(1), latitude, longitude, height?.elevation ?? "", height?.verticalDatum ?? "",
    height?.dataset ?? "", height?.sourceId ?? "", height?.resolution ?? "", part + 1,
  ]);
  return [
    ["distance_m", "latitude", "longitude", "elevation_m", "height_reference", "dataset", "source", "resolution_m", "track_part"],
    ...rows,
  ].map((row) => row.map(cell).join(",")).join("\r\n") + "\r\n";
}

export function readGpx(text: string): Point[][] {
  const gpx = new DOMParser().parseFromString(text, "application/xml");
  if (gpx.getElementsByTagName("parsererror").length || gpx.documentElement.localName !== "gpx") {
    throw new RouteError("This file could not be read as GPX.");
  }
  const lines = (parent: string, child: string) => Array.from(gpx.getElementsByTagNameNS("*", parent), (line) =>
    Array.from(line.getElementsByTagNameNS("*", child), (point) => ({
      latitude: Number.parseFloat(point.getAttribute("lat") ?? ""),
      longitude: Number.parseFloat(point.getAttribute("lon") ?? ""),
    })).filter(({ latitude, longitude }) => Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180));
  const tracks = lines("trkseg", "trkpt").filter((line) => line.length > 1);
  const found = tracks.length ? tracks : lines("rte", "rtept").filter((line) => line.length > 1);
  if (!found.length) throw new RouteError("This GPX file has no track or route, only single points or nothing at all.");
  return found;
}
