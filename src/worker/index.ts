import { PackedDegreeDataset } from '../core/packed-degrees.ts';
import { ProjectedTerrain } from '../core/projected-terrain.ts';
import { TerrainCatalog, TerrainDataset } from '../core/terrain.ts';
import { handleApi } from './api.ts';
import { R2TerrainStorage } from './storage.ts';

interface Env {
  ASSETS: Fetcher;
  TERRAIN: R2Bucket;
  DATASET_RELEASE: string;
  GLOBAL_DATASET_RELEASE?: string;
  US_DATASET_RELEASE?: string;
  DE_DATASET_RELEASE?: string;
  IS_DATASET_RELEASE?: string;
  MAPTERHORN_DATASET_RELEASE?: string;
  CF_VERSION_METADATA?: WorkerVersionMetadata;
  API_RATE: RateLimit;
}

let terrain: {
  release: string; globalRelease?: string; usRelease?: string; deRelease?: string; isRelease?: string; regionalRelease?: string;
  catalog: TerrainCatalog;
} | undefined;

function requesterKey(request: Request): string {
  const ip = request.headers.get('CF-Connecting-IP') ?? '';
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) return ip;
  if (!/^[\da-f:]{2,39}$/i.test(ip) || !ip.includes(':')) return 'unknown';
  try {
    const hostname = new URL(`http://[${ip}]`).hostname.slice(1, -1);
    const [head, tail] = hostname.split('::');
    const prefix = head ? head.split(':') : [];
    if (tail !== undefined) {
      const suffix = tail ? tail.split(':') : [];
      prefix.push(...Array<string>(8 - prefix.length - suffix.length).fill('0'), ...suffix);
    }
    return `${prefix.slice(0, 4).join(':')}::/64`;
  } catch {
    return 'unknown';
  }
}


async function servePage(request: Request, assets: Fetcher): Promise<Response> {
  // Fetch a fresh representation even if the browser supplies a validator or a range.
  if (request.method !== 'GET' && request.method !== 'HEAD') return assets.fetch(request);
  const headers = new Headers(request.headers);
  for (const header of ['If-None-Match', 'If-Modified-Since', 'If-Range', 'Range']) headers.delete(header);
  const asset = await assets.fetch(new Request(request, { headers, redirect: 'manual' }));
  if (asset.status !== 200 || !asset.headers.get('Content-Type')?.startsWith('text/html')) return asset;

  const response = new Response(asset.body, asset);
  const policy = response.headers.get('Content-Security-Policy');
  if (policy) {
    // Cloudflare copies this nonce onto the Precursor scripts it injects into the HTML.
    const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
    response.headers.set('Content-Security-Policy', policy.replace(/(^|;)\s*script-src\s+[^;]*/, `$& 'nonce-${nonce}'`));
  }
  response.headers.set('Cache-Control', 'no-store');
  response.headers.delete('ETag');
  response.headers.delete('Last-Modified');
  return response;
}

export default {
  fetch(request, env, context) {
    const { pathname, origin } = new URL(request.url);
    if (pathname === '/' || pathname === '/index.html') return servePage(request, env.ASSETS);

    const key = requesterKey(request);
    const {
      DATASET_RELEASE: release, GLOBAL_DATASET_RELEASE: globalRelease, US_DATASET_RELEASE: usRelease, DE_DATASET_RELEASE: deRelease,
      IS_DATASET_RELEASE: isRelease, MAPTERHORN_DATASET_RELEASE: regionalRelease,
    } = env;
    return handleApi(request, {
      catalog: () => {
        if (!terrain || terrain.release !== release || terrain.globalRelease !== globalRelease ||
            terrain.usRelease !== usRelease || terrain.deRelease !== deRelease || terrain.isRelease !== isRelease ||
            terrain.regionalRelease !== regionalRelease) {
          const sources = [
            new TerrainDataset(release),
            ...(deRelease ? new ProjectedTerrain('germany', deRelease).sources() : []),
            ...(usRelease ? [new PackedDegreeDataset('usgs3dep13', usRelease)] : []),
            ...(isRelease ? new ProjectedTerrain('iceland', isRelease).sources() : []),
            ...(globalRelease ? [new PackedDegreeDataset('glo30', globalRelease)] : []),
          ];
          const regional = regionalRelease ? new ProjectedTerrain('regional', regionalRelease) : undefined;
          const catalog = new TerrainCatalog(sources, regional && ((storage) => regional.regionalSources(storage)));
          terrain = { release, globalRelease, usRelease, deRelease, isRelease, regionalRelease, catalog };
        }
        return terrain.catalog;
      },
      cacheGeneration: JSON.stringify([env.CF_VERSION_METADATA?.id, release, deRelease, usRelease, isRelease, globalRelease, regionalRelease]),
      storage: new R2TerrainStorage(env.TERRAIN, origin, context),
      allow: async (count) => (await env.API_RATE.limit({ key, delta: 2 + count })).success,
    });
  },
} satisfies ExportedHandler<Env>;
