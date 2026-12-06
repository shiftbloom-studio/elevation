import proj4 from 'proj4';
import { PACKED_HEADER_BYTES, readPackedHeader } from './packed-raster.ts';
import type { PackedRasterHeader } from './packed-raster.ts';
import { forEachTile, isRecord, readCell, RELEASE_PATTERN, TerrainTileCache, TILE_SIZE } from './terrain.ts';
import type { DatasetMetadata, Location, TerrainProvenance, TerrainSource, TerrainStorage, TileRange } from './terrain.ts';

const westBin = 50;
const southBin = 470;
const binWidth = 110;
const binHeight = 90;
const maxRasterDimension = 65_535;
const maxHeaderBytes = 300_000;
const maxLayerCount = 64;
const indexCacheSize = 16;
const headerCacheSize = 32;
const blockCells = TILE_SIZE * TILE_SIZE;
const germanMagic = 0x47333044; // G30D stores the four Float32 bytes in separate planes.
const pixelTolerance = 1e-8;
const stepTolerance = 1e-6;
const projections = new Map([
  [25832, proj4('EPSG:4326', '+proj=utm +zone=32 +ellps=GRS80 +towgs84=0,0,0 +units=m +no_defs')],
  [25833, proj4('EPSG:4326', '+proj=utm +zone=33 +ellps=GRS80 +towgs84=0,0,0 +units=m +no_defs')],
]);

type Resolution = 0.25 | 1;

interface Layer {
  id: string;
  resolution: Resolution;
  verticalDatum: string;
  producer: string;
  attribution: string;
  priority: number;
}

interface Manifest {
  layers: Map<string, Layer>;
  coverage: Uint8Array;
}

interface Raster {
  layer: Layer;
  member: number;
  west: number;
  south: number;
  east: number;
  north: number;
  width: number;
  height: number;
}

interface RasterGroup {
  raster: Raster;
  points: number[];
}

interface BlockGroup {
  key: string;
  range: TileRange;
  verticalDatum: string;
  provenance: TerrainProvenance;
  points: { index: number; cellIndex: number }[];
}

function parseManifest(value: unknown, release: string): Manifest {
  if (!isRecord(value) || value.schema !== 1 || value.dataset !== 'de-dgm' || value.release !== release ||
      !Array.isArray(value.layers) || value.layers.length === 0 || value.layers.length > maxLayerCount ||
      typeof value.coverage !== 'string') {
    throw new Error('Invalid German terrain manifest');
  }
  const layers = new Map<string, Layer>();
  for (const [priority, layer] of value.layers.entries()) {
    if (!isRecord(layer) || typeof layer.id !== 'string' || !RELEASE_PATTERN.test(layer.id) || layers.has(layer.id) ||
        (layer.resolution !== 0.25 && layer.resolution !== 1) || typeof layer.verticalDatum !== 'string' ||
        !/^(?:source-defined|EPSG:[1-9]\d{0,7})$/.test(layer.verticalDatum) ||
        typeof layer.producer !== 'string' || !layer.producer || typeof layer.attribution !== 'string' || !layer.attribution) {
      throw new Error('Invalid German terrain layer');
    }
    const { id, resolution, verticalDatum, producer, attribution } = layer;
    layers.set(id, { id, resolution, verticalDatum, producer, attribution, priority });
  }
  const coverage = Uint8Array.from(atob(value.coverage), (character) => character.charCodeAt(0));
  if (coverage.length !== Math.ceil(binWidth * binHeight / 8) || !coverage.some((byte) => byte !== 0)) {
    throw new Error('Invalid German terrain coverage');
  }
  return { layers, coverage };
}

function parseIndex(value: unknown, layers: Map<string, Layer>): Raster[] {
  if (!isRecord(value) || !Array.isArray(value.rasters) || value.rasters.length === 0) {
    throw new Error('Invalid German terrain index');
  }
  const seen = new Set<string>();
  const rasters = value.rasters.map((entry: unknown): Raster => {
    if (!Array.isArray(entry) || entry.length !== 8) throw new Error('Invalid German terrain index entry');
    const [layerId, member, west, south, east, north, width, height] = entry as unknown[];
    const layer = typeof layerId === 'string' ? layers.get(layerId) : undefined;
    if (!layer || typeof member !== 'number' || !Number.isSafeInteger(member) || member < 0 ||
        typeof width !== 'number' || !Number.isSafeInteger(width) || width < 1 || width > maxRasterDimension ||
        typeof height !== 'number' || !Number.isSafeInteger(height) || height < 1 || height > maxRasterDimension ||
        typeof west !== 'number' || typeof south !== 'number' || typeof east !== 'number' || typeof north !== 'number' ||
        ![west, south, east, north].every(Number.isFinite) || west < -180 || east > 180 || west >= east ||
        south < -90 || north > 90 || south >= north) {
      throw new Error('Invalid German terrain raster entry');
    }
    const key = `${layer.id}/${member}`;
    if (seen.has(key)) throw new Error('Duplicate German terrain raster entry');
    seen.add(key);
    return { layer, member, west, south, east, north, width, height };
  });
  return rasters.sort((a, b) => a.layer.priority - b.layer.priority || a.member - b.member);
}

function binFor({ latitude, longitude }: Location) {
  const x = Math.floor(longitude * 10) - westBin;
  const y = Math.floor(latitude * 10) - southBin;
  if (x >= 0 && x < binWidth && y >= 0 && y < binHeight) return { x, y };
  return undefined;
}

function remember<T>(map: Map<string, T>, key: string, value: T, capacity: number): T {
  map.delete(key);
  map.set(key, value);
  if (map.size > capacity) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  return value;
}

export class GermanTerrain {
  readonly release: string;
  private manifest?: Manifest;
  private readonly indexes = new Map<string, Raster[]>();
  private readonly headers = new Map<string, PackedRasterHeader>();
  private readonly tiles = new TerrainTileCache(32);

  constructor(release: string) {
    if (!RELEASE_PATTERN.test(release)) throw new Error('Invalid German terrain release configuration');
    this.release = release;
  }

  sources(): TerrainSource[] {
    return ([0.25, 1] as const).map((resolution) => ({
      resolution,
      metadata: async (storage) => {
        const { layers } = await this.getManifest(storage);
        const matching = [...layers.values()].filter((layer) => layer.resolution === resolution);
        return matching.length ? this.dataset(resolution, matching) : null;
      },
      sample: (locations, storage) => this.sample(resolution, locations, storage),
    }));
  }

  private dataset(resolution: Resolution, layers?: Layer[]): DatasetMetadata {
    return {
      id: resolution === 1 ? 'de-dgm1' : 'de-dgm025', release: this.release, source: 'Mapterhorn',
      producer: 'German state surveying authorities', resolution, verticalDatum: 'source-defined',
      scope: 'national', attribution: 'https://mapterhorn.com/attribution/',
      sources: layers?.map(({ id, producer, attribution, verticalDatum }) => ({ id, producer, attribution, verticalDatum })),
    };
  }

  private async getManifest(storage: TerrainStorage) {
    this.manifest ??= parseManifest(await storage.readManifest(this.release), this.release);
    return this.manifest;
  }

  private async getIndex(key: string, manifest: Manifest, storage: TerrainStorage) {
    const rasters = this.indexes.get(key) ?? parseIndex(await storage.readIndex(key), manifest.layers);
    return remember(this.indexes, key, rasters, indexCacheSize);
  }

  private async getHeader(key: string, raster: Raster, storage: TerrainStorage) {
    let result = this.headers.get(key);
    if (!result) {
      const blockCount = Math.ceil(raster.width / TILE_SIZE) * Math.ceil(raster.height / TILE_SIZE);
      const length = PACKED_HEADER_BYTES + (blockCount + 1) * 4;
      if (length > maxHeaderBytes) throw new Error('German terrain raster index is too large');
      const { header, size } = await storage.readHeader(key, length);
      result = readPackedHeader(header, size, maxRasterDimension, germanMagic);
      if (result.width !== raster.width || result.height !== raster.height ||
          Math.abs(result.xStep - raster.layer.resolution) > stepTolerance ||
          Math.abs(result.yStep - raster.layer.resolution) > stepTolerance || !projections.has(result.referenceCode)) {
        throw new Error('Invalid German terrain raster grid');
      }
    }
    return remember(this.headers, key, result, headerCacheSize);
  }

  private async sample(resolution: Resolution, locations: Location[], storage: TerrainStorage) {
    const dataset = this.dataset(resolution);
    const elevations: (number | null)[] = locations.map(() => null);
    const verticalDatums: (string | undefined)[] = [];
    const provenance: (TerrainProvenance | undefined)[] = [];
    const bins = locations.map(binFor);
    if (!bins.some(Boolean)) return { dataset, elevations };

    const manifest = await this.getManifest(storage);
    if (![...manifest.layers.values()].some((layer) => layer.resolution === resolution)) return { dataset, elevations };

    const indexes = new Map<string, number[]>();
    for (const [index, bin] of bins.entries()) {
      if (!bin) continue;
      const bit = bin.y * binWidth + bin.x;
      if ((manifest.coverage[bit >> 3] & (1 << (bit & 7))) === 0) continue;
      const key = `${this.release}/index/${bin.y}/${bin.x}.json`;
      const points = indexes.get(key) ?? [];
      points.push(index);
      indexes.set(key, points);
    }

    const candidates: Raster[][] = locations.map(() => []);
    await forEachTile(indexes, async (key, points) => {
      const rasters = (await this.getIndex(key, manifest, storage)).filter((raster) => raster.layer.resolution === resolution);
      for (const index of points) {
        const { longitude, latitude } = locations[index];
        candidates[index] = rasters.filter(({ west, south, east, north }) =>
          longitude >= west && longitude <= east && latitude >= south && latitude <= north);
      }
    });

    const projected = new Map<number, (number[] | undefined)[]>();
    const sample = new DataView(new ArrayBuffer(4));
    for (let attempt = 0; ; attempt++) {
      const groups = new Map<string, RasterGroup>();
      for (const [index, rasters] of candidates.entries()) {
        if (elevations[index] !== null || attempt >= rasters.length) continue;
        const raster = rasters[attempt];
        const key = `${this.release}/rasters/${raster.layer.id}/${raster.member}.g30`;
        const group = groups.get(key) ?? { raster, points: [] };
        group.points.push(index);
        groups.set(key, group);
      }
      if (!groups.size) break;

      const blocks = new Map<string, BlockGroup>();
      await forEachTile(groups, async (key, { raster, points }) => {
        const header = await this.getHeader(key, raster, storage);
        const epsg = header.referenceCode;
        const coordinates = projected.get(epsg) ?? [];
        projected.set(epsg, coordinates);
        const project = projections.get(epsg)!;
        const source = { sourceId: raster.layer.id, horizontalCrs: `EPSG:${epsg}` };
        for (const index of points) {
          const { longitude, latitude } = locations[index];
          const [easting, northing] = coordinates[index] ??= project.forward([longitude, latitude]);
          const x = Math.floor((easting - header.originWest) / header.xStep + pixelTolerance);
          const y = Math.floor((header.originNorth - northing) / header.yStep + pixelTolerance);
          // A geographic index bounding box is broader than the projected raster footprint.
          if (x < 0 || x >= header.width || y < 0 || y >= header.height) continue;

          const block = Math.floor(y / TILE_SIZE) * header.columns + Math.floor(x / TILE_SIZE);
          const offset = header.offsets[block];
          const length = header.offsets[block + 1] - offset;
          if (!length) continue;
          const blockKey = `${key}/${block}`;
          const group = blocks.get(blockKey) ?? {
            key, range: { offset, length }, points: [], verticalDatum: raster.layer.verticalDatum, provenance: source,
          };
          const cellIndex = (y % TILE_SIZE) * TILE_SIZE + x % TILE_SIZE;
          group.points.push({ index, cellIndex });
          blocks.set(blockKey, group);
        }
      });

      await forEachTile(blocks, async (_, { key, range, points, verticalDatum, provenance: source }) => {
        const tile = await this.tiles.get(key, storage, range);
        for (const { index, cellIndex } of points) {
          for (let byte = 0; byte < 4; byte++) sample.setUint8(byte, tile.getUint8(cellIndex + byte * blockCells));
          elevations[index] = readCell(sample, 0);
          verticalDatums[index] = verticalDatum;
          provenance[index] = source;
        }
      });
    }
    return { dataset, elevations, verticalDatums, provenance };
  }
}
