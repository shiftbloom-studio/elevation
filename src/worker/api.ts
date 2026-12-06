import { ByteLimitError, readBytes } from '../core/bytes.ts';
import { isRecord } from '../core/terrain.ts';
import type { Location, TerrainCatalog, TerrainSample, TerrainStorage } from '../core/terrain.ts';

const MAX_LOCATIONS = 32;
const MAX_BODY_BYTES = 8192;
const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const textEncoder = new TextEncoder();
const metadataCache = 'private, no-cache';
const elevationCache = 'private, max-age=60, must-revalidate';

const responseHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Expose-Headers': 'Retry-After, Link, ETag, X-Elevation-Generation',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'Cross-Origin-Resource-Policy': 'cross-origin',
  Link: '</third-party-notices.txt>; rel="license"',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000',
  'X-Content-Type-Options': 'nosniff',
};

const noData = { code: 'NO_DATA', message: 'No terrain data is available at this location.' };

class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly headers?: Record<string, string>;

  constructor(status: number, code: string, message: string, headers?: Record<string, string>) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

interface ApiServices {
  catalog: () => TerrainCatalog;
  storage: TerrainStorage;
  allow: (count: number) => Promise<boolean>;
  cacheGeneration: string;
}

function json(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return Response.json(body, { status, headers: { ...responseHeaders, ...headers } });
}

async function digest(content: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', textEncoder.encode(content)));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function matchesValidator(value: string | null, tag: string): boolean {
  if (value === null) return false;
  if (value.trim() === '*') return true;
  // Compare opaque tags weakly and keep commas inside a quoted tag.
  for (const match of value.matchAll(/(?:^|,)\s*(?:W\/)?"([^"]*)"(?=\s*(?:,|$))/g)) {
    if (match[1] === tag) return true;
  }
  return false;
}

async function cacheableJson(request: Request, value: unknown, policy: string, generation: string): Promise<Response> {
  const body = JSON.stringify(value);
  const [version, tag] = await Promise.all([digest(generation), digest(`${generation}\n${body}`)]);
  const headers = {
    ...responseHeaders,
    'Cache-Control': policy,
    'X-Elevation-Generation': version,
    ETag: `W/"${tag}"`,
  };
  if (matchesValidator(request.headers.get('If-None-Match'), tag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(body, { headers: { ...headers, 'Content-Type': 'application/json' } });
}

function invalidRequest(message: string): ApiError {
  return new ApiError(400, 'INVALID_REQUEST', message);
}

function toLocation(latitude: unknown, longitude: unknown): Location {
  if (typeof latitude !== 'number' || typeof longitude !== 'number' ||
      !Number.isFinite(latitude) || !Number.isFinite(longitude) ||
      latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    throw new ApiError(400, 'INVALID_COORDINATES', 'Provide a latitude from −90 to 90 and a longitude from −180 to 180.');
  }
  return { latitude, longitude };
}

function queryLocation(url: URL): Location {
  const params = url.searchParams;
  const longitudeKeys = ['lon', 'lng', 'long'];
  if (url.search.length > 256 || Array.from(params.keys()).some((key) => key !== 'lat' && !longitudeKeys.includes(key))) {
    throw invalidRequest('Use the lat parameter and one of lon, lng or long.');
  }
  const latitudes = params.getAll('lat');
  const longitudes = longitudeKeys.flatMap((key) => params.getAll(key));
  if (latitudes.length > 1 || longitudes.length > 1) throw invalidRequest('Provide each coordinate exactly once.');
  const latitude = latitudes[0] ?? '';
  const longitude = longitudes[0] ?? '';
  return toLocation(NUMBER.test(latitude) ? Number(latitude) : null, NUMBER.test(longitude) ? Number(longitude) : null);
}

async function batchLocations(request: Request): Promise<Location[]> {
  if (request.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json' ||
      (request.headers.get('Content-Encoding') ?? 'identity').toLowerCase() !== 'identity') {
    throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send an uncompressed application/json body.');
  }

  let input: unknown;
  try {
    if (Number(request.headers.get('Content-Length')) > MAX_BODY_BYTES) throw new ByteLimitError();
    const bytes = await readBytes(request.body, MAX_BODY_BYTES);
    input = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch (error) {
    if (error instanceof ByteLimitError) {
      throw new ApiError(413, 'PAYLOAD_TOO_LARGE', `The request body must be ${MAX_BODY_BYTES} bytes or less.`);
    }
    throw invalidRequest('Send a valid UTF-8 JSON object.');
  }

  if (!isRecord(input) || Object.keys(input).length !== 1 || !Array.isArray(input.locations) ||
      input.locations.length < 1 || input.locations.length > MAX_LOCATIONS) {
    throw invalidRequest(`Send a locations array containing 1 to ${MAX_LOCATIONS} coordinate pairs.`);
  }
  return input.locations.map((location: unknown) => {
    if (!isRecord(location) || Object.keys(location).some((key) => key !== 'latitude' && key !== 'longitude')) {
      throw invalidRequest('Each location must contain latitude and longitude only.');
    }
    return toLocation(location.latitude, location.longitude);
  });
}

function result(location: Location, { elevation, dataset, verticalDatum, provenance }: TerrainSample) {
  return {
    ...location, elevation, unit: 'm', resolution: dataset.resolution,
    dataset: dataset.id, release: dataset.release, verticalDatum, ...provenance,
  };
}

function rateLimited(): ApiError {
  return new ApiError(429, 'RATE_LIMITED', 'Too many requests or coordinates. Try again shortly.', { 'Retry-After': '10' });
}

export async function handleApi(request: Request, services: ApiServices): Promise<Response> {
  const url = new URL(request.url);
  const metadata = url.pathname === '/api' || url.pathname === '/api/';
  const lookup = url.pathname === '/api/elevation' || url.pathname === '/api/elevation/';
  try {
    if (!metadata && !lookup) throw new ApiError(404, 'NOT_FOUND', 'API route not found.');
    const allow = lookup ? 'GET, POST, OPTIONS' : 'GET, OPTIONS';
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          ...responseHeaders, Allow: allow, 'Access-Control-Allow-Methods': allow,
          'Access-Control-Allow-Headers': 'Content-Type, If-None-Match', 'Access-Control-Max-Age': '600',
        },
      });
    }
    if (request.method !== 'GET' && (!lookup || request.method !== 'POST')) {
      throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'This method is unavailable for the requested route.', { Allow: allow });
    }
    if (metadata) {
      if (!await services.allow(1)) throw rateLimited();
      if (url.search) throw invalidRequest('This route does not accept query parameters.');
      const datasets = await services.catalog().metadata(services.storage);
      const dataset = datasets.find(({ id }) => id === 'at1') ?? datasets[0];
      return await cacheableJson(request, { dataset, datasets, limits: { maxLocations: MAX_LOCATIONS } }, metadataCache, services.cacheGeneration);
    }

    const single = request.method === 'GET';
    let locations: Location[];
    try {
      if (!single && url.search) throw invalidRequest('Send coordinates in the JSON body for batch requests.');
      locations = single ? [queryLocation(url)] : await batchLocations(request);
    } catch (error) {
      if (error instanceof ApiError && !await services.allow(1)) throw rateLimited();
      throw error;
    }
    if (!await services.allow(locations.length)) throw rateLimited();
    const samples = await services.catalog().sample(locations, services.storage);
    if (single) {
      const sample = samples[0];
      if (!sample) return json({ error: noData }, 404);
      return await cacheableJson(request, result(locations[0], sample), elevationCache, services.cacheGeneration);
    }
    return json({ results: locations.map((location, index) => {
      const sample = samples[index];
      return sample ? result(location, sample) : { ...location, error: noData };
    }) });
  } catch (error) {
    if (error instanceof ApiError) return json({ error: { code: error.code, message: error.message } }, error.status, error.headers);
    console.error('Elevation API dependency failure', error instanceof Error ? error.name : 'UnknownError');
    return json({ error: { code: 'DATA_UNAVAILABLE', message: 'The elevation dataset is temporarily unavailable.' } }, 503, { 'Retry-After': '15' });
  }
}
