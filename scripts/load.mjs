import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const defaults = {
  url: 'http://127.0.0.1:8787',
  mode: 'single',
  rate: '100',
  seconds: '30',
  'batch-size': '8',
  'max-in-flight': '512',
  'max-arrival-delay-ms': '50',
  'timeout-ms': '3000',
  'max-p95-ms': '150',
  'max-p99-ms': '300',
  'max-error-rate': '0.001',
};

const defaultPoints = [
  { latitude: 48.208174, longitude: 16.373819 },
  { latitude: 48.209173, longitude: 16.373572 },
  { latitude: 48.208581, longitude: 16.373125 },
  { latitude: 48.207692, longitude: 16.372126 },
  { latitude: 48.207568, longitude: 16.374407 },
  { latitude: 48.207934, longitude: 16.375536 },
  { latitude: 48.209023, longitude: 16.375331 },
  { latitude: 48.210111, longitude: 16.371906 },
];

function readOptions() {
  const { values } = parseArgs({
    options: {
      ...Object.fromEntries(Object.entries(defaults).map(([name, value]) => [name, { type: 'string', default: value }])),
      points: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(`Usage: node scripts/load.mjs [options]

  --url <origin>          Worker origin (default ${defaults.url})
  --mode single|batch|mixed (default ${defaults.mode}, mixed alternates methods)
  --rate <requests/s>     Total arrival rate (default ${defaults.rate})
  --seconds <seconds>     Scheduling duration (default ${defaults.seconds})
  --points <file.json>    Array of covered {latitude,longitude} points
  --batch-size <count>    Coordinates per POST (default ${defaults['batch-size']}, max 32)
  --max-in-flight <count> Outstanding requests before dropping arrivals (default ${defaults['max-in-flight']})
  --max-arrival-delay-ms <ms> Drop arrivals delayed past this scheduler tolerance (default ${defaults['max-arrival-delay-ms']})
  --timeout-ms <ms>       Deadline for headers and response body (default ${defaults['timeout-ms']})
  --max-p95-ms <ms>       Per-method p95 target (default ${defaults['max-p95-ms']})
  --max-p99-ms <ms>       Per-method p99 target (default ${defaults['max-p99-ms']})
  --max-error-rate <rate> Failed requests divided by started requests per method (default ${defaults['max-error-rate']})

Any dropped arrival fails the run. Only loopback origins may use plain HTTP.`);
    return null;
  }

  if (!['single', 'batch', 'mixed'].includes(values.mode)) {
    throw new Error('--mode must be single, batch, or mixed.');
  }

  const origin = new URL(values.url);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
  if ((origin.protocol !== 'https:' && !(loopback && origin.protocol === 'http:')) ||
      origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('--url must be an HTTPS origin or an HTTP loopback origin.');
  }

  return {
    endpoint: new URL('/api/elevation', origin),
    mode: values.mode,
    rate: numberOption(values, 'rate', 1, 1000),
    seconds: numberOption(values, 'seconds', 1, 1800),
    batchSize: numberOption(values, 'batch-size', 1, 32),
    maxInFlight: numberOption(values, 'max-in-flight', 1, 4096),
    maxArrivalDelayMs: numberOption(values, 'max-arrival-delay-ms', 1, 1000),
    timeoutMs: numberOption(values, 'timeout-ms', 1, 60_000),
    maxP95Ms: numberOption(values, 'max-p95-ms', 1, 60_000),
    maxP99Ms: numberOption(values, 'max-p99-ms', 1, 60_000),
    maxErrorRate: numberOption(values, 'max-error-rate', 0, 1, false),
    pointsFile: values.points,
  };
}

function numberOption(values, name, min, max, integer = true) {
  const raw = values[name];
  const value = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new Error(`--${name} must be ${integer ? 'an integer' : 'a number'} from ${min} to ${max}.`);
  }
  return value;
}

async function loadPoints(file) {
  if (!file) return defaultPoints;
  const points = JSON.parse(await readFile(file, 'utf8'));
  if (!Array.isArray(points) || points.length === 0 || !points.every((point) => point &&
      Number.isFinite(point.latitude) && Math.abs(point.latitude) <= 90 &&
      Number.isFinite(point.longitude) && Math.abs(point.longitude) <= 180)) {
    throw new Error('--points must contain a nonempty JSON array of valid {latitude,longitude} objects.');
  }
  return points.map(({ latitude, longitude }) => ({ latitude, longitude }));
}

function makeRequest(endpoint, mode, locations, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs);
  if (mode === 'batch') {
    return new Request(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ locations }),
      redirect: 'error',
      signal,
    });
  }

  const [{ latitude, longitude }] = locations;
  const url = new URL(endpoint);
  url.searchParams.set('lat', latitude);
  url.searchParams.set('lon', longitude);
  return new Request(url, { redirect: 'error', signal });
}

async function probe(options, mode, locations) {
  try {
    const response = await fetch(makeRequest(options.endpoint, mode, locations, options.timeoutMs));
    if (response.status !== 200) {
      await response.body?.cancel();
      return `http_${response.status}`;
    }
    const payload = await response.json();
    const results = mode === 'batch' ? payload?.results : [payload];
    if (!Array.isArray(results) || results.length !== locations.length) return 'invalid_response';
    for (const [index, result] of results.entries()) {
      const { latitude, longitude } = locations[index];
      if (result?.error?.code === 'NO_DATA') return 'uncovered_point';
      const sourceResolution = { at1: 1, 'de-dgm1': 1, 'de-dgm025': 0.25, usgs3dep13: 10, 'is-dem': 10, glo30: 30 }[result?.dataset];
      if (result?.latitude !== latitude || result?.longitude !== longitude ||
          !Number.isFinite(result.elevation) || result.unit !== 'm' || typeof sourceResolution !== 'number' ||
          result.resolution !== sourceResolution || typeof result.release !== 'string' || typeof result.verticalDatum !== 'string') {
        return 'invalid_response';
      }
    }
    return null;
  } catch (error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') return 'timeout';
    if (error.name === 'SyntaxError') return 'invalid_json';
    return 'network_error';
  }
}

function percentiles(samples) {
  if (samples.length === 0) return { p50: null, p95: null, p99: null };
  samples.sort((a, b) => a - b);
  const percentile = (rank) => Number(samples[Math.ceil(rank * samples.length) - 1].toFixed(2));
  return { p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99) };
}

function report(options, byMode) {
  const scenarios = {};
  for (const [mode, data] of Object.entries(byMode)) {
    const { drops, started, durations, errors, arrivalDelays } = data;
    const dropped = drops.scheduler + drops.concurrency;
    const failed = started - durations.length;
    const errorRate = started > 0 ? failed / started : null;
    const latencyMs = percentiles(durations);
    const passed = dropped === 0 && errorRate !== null && errorRate <= options.maxErrorRate &&
      latencyMs.p95 !== null && latencyMs.p95 <= options.maxP95Ms && latencyMs.p99 <= options.maxP99Ms;
    scenarios[mode] = {
      scheduled: started + dropped,
      started,
      startedPerSecond: started / options.seconds,
      successful: durations.length,
      failed,
      dropped,
      dropReasons: drops,
      errorRate,
      errors,
      latencyMs,
      arrivalDelayMs: percentiles(arrivalDelays),
      passed,
    };
  }
  const passed = Object.values(scenarios).every((scenario) => scenario.passed);
  console.log(JSON.stringify({
    target: options.endpoint.href,
    targetRequestsPerSecond: options.rate,
    durationSeconds: options.seconds,
    batchSize: options.mode === 'single' ? undefined : options.batchSize,
    thresholds: {
      maxP95Ms: options.maxP95Ms,
      maxP99Ms: options.maxP99Ms,
      maxErrorRate: options.maxErrorRate,
      maxArrivalDelayMs: options.maxArrivalDelayMs,
      maxDropped: 0,
    },
    scenarios,
    passed,
  }, null, 2));
  if (!passed) process.exitCode = 1;
}

async function run(options, points) {
  const modes = options.mode === 'mixed' ? ['single', 'batch'] : [options.mode];
  const byMode = Object.fromEntries(modes.map((mode) => [mode, {
    started: 0, drops: { scheduler: 0, concurrency: 0 }, durations: [], errors: {}, arrivalDelays: [],
  }]));
  const inFlight = new Set();
  const intervalMs = 1000 / options.rate;
  const start = performance.now();
  let pointIndex = 0;

  for (let index = 0; index < options.rate * options.seconds; index += 1) {
    const mode = modes[index % modes.length];
    const data = byMode[mode];
    const due = start + index * intervalMs;
    const wait = due - performance.now();
    if (wait > 0) await sleep(Math.ceil(wait));

    const sentAt = performance.now();
    const lateBy = Math.max(0, sentAt - due);
    if (lateBy > options.maxArrivalDelayMs || inFlight.size >= options.maxInFlight) {
      const reason = lateBy > options.maxArrivalDelayMs ? 'scheduler' : 'concurrency';
      data.drops[reason] += 1;
      continue;
    }

    const count = mode === 'batch' ? options.batchSize : 1;
    const locations = Array.from({ length: count }, () => {
      const point = points[pointIndex];
      pointIndex = (pointIndex + 1) % points.length;
      return point;
    });
    data.started += 1;
    data.arrivalDelays.push(lateBy);
    const pending = probe(options, mode, locations).then((failure) => {
      if (failure) data.errors[failure] = (data.errors[failure] ?? 0) + 1;
      else data.durations.push(performance.now() - sentAt);
    }).finally(() => inFlight.delete(pending));
    inFlight.add(pending);
  }

  await Promise.all(inFlight);
  report(options, byMode);
}

try {
  const options = readOptions();
  if (options) await run(options, await loadPoints(options.pointsFile));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
