import { TerrainDataset } from '../core/terrain.ts';
import { handleApi } from './api.ts';
import { R2TerrainStorage } from './storage.ts';

interface Env {
  TERRAIN: R2Bucket;
  DATASET_RELEASE: string;
  API_RATE: RateLimit;
}

let dataset: TerrainDataset | undefined;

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

export default {
  fetch(request, env, context) {
    const key = requesterKey(request);
    return handleApi(request, {
      dataset: () => {
        if (dataset?.release !== env.DATASET_RELEASE) dataset = new TerrainDataset(env.DATASET_RELEASE);
        return dataset;
      },
      storage: new R2TerrainStorage(env.TERRAIN, new URL(request.url).origin, context),
      allow: async (count) => (await env.API_RATE.limit({ key, delta: 2 + count })).success,
    });
  },
} satisfies ExportedHandler<Env>;
