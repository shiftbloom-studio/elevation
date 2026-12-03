import { readBytes } from '../core/bytes.ts';
import { MANIFEST_MAX_BYTES, TILE_BYTES, TILE_MAX_COMPRESSED_BYTES } from '../core/terrain.ts';
import type { TerrainStorage } from '../core/terrain.ts';

async function decodeTile(bytes: Uint8Array<ArrayBuffer>): Promise<DataView> {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  const decoded = await readBytes(stream, TILE_BYTES);
  if (decoded.byteLength !== TILE_BYTES) throw new Error('Invalid terrain tile payload');
  return new DataView(decoded.buffer);
}

export class R2TerrainStorage implements TerrainStorage {
  private readonly bucket: R2Bucket;
  private readonly origin: string;
  private readonly context: ExecutionContext;

  constructor(bucket: R2Bucket, origin: string, context: ExecutionContext) {
    this.bucket = bucket;
    this.origin = origin;
    this.context = context;
  }

  async readManifest(release: string): Promise<unknown> {
    const object = await this.bucket.get(`${release}/manifest.json`);
    if (!object || object.size > MANIFEST_MAX_BYTES) {
      await object?.body.cancel();
      throw new Error('Terrain manifest unavailable');
    }
    const bytes = await readBytes(object.body, MANIFEST_MAX_BYTES);
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
  }

  async readTile(key: string): Promise<DataView> {
    const cacheKey = new Request(`${this.origin}/__terrain_cache/${key}`);
    let cache: Cache | undefined;
    try {
      cache = await caches.open('elevation-terrain-v1');
      const cached = await cache.match(cacheKey);
      if (cached) return await decodeTile(await readBytes(cached.body, TILE_MAX_COMPRESSED_BYTES));
    } catch {
      // The private bucket is authoritative even when edge cache is unavailable.
    }

    const object = await this.bucket.get(key);
    if (!object || object.size > TILE_MAX_COMPRESSED_BYTES) {
      await object?.body.cancel();
      throw new Error('Expected terrain tile unavailable');
    }
    const bytes = await readBytes(object.body, TILE_MAX_COMPRESSED_BYTES);
    const tile = await decodeTile(bytes);
    if (cache) {
      const cacheResponse = new Response(bytes, {
        headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'public, max-age=604800, immutable' },
      });
      this.context.waitUntil(cache.put(cacheKey, cacheResponse).catch(() => undefined));
    }
    return tile;
  }
}
