import proj4 from 'proj4';
import { PACKED_HEADER_BYTES, readPackedHeader } from './packed-raster.ts';
import type { PackedRasterHeader } from './packed-raster.ts';
import { forEachTile, isRecord, readCell, RELEASE_PATTERN, TerrainTileCache, TILE_SIZE } from './terrain.ts';
import type { DatasetMetadata, Location, TerrainProvenance, TerrainSource, TerrainStorage, TileRange } from './terrain.ts';

const maxRasterDimension = 65_535;
const maxHeaderBytes = 300_000;
const maxLayerCount = 64;
const indexCacheSize = 16;
const headerCacheSize = 32;
const blockCells = TILE_SIZE * TILE_SIZE;
const projectedMagic = 0x47333044; // G30D stores the four Float32 bytes in separate planes.
const pixelTolerance = 1e-8;
const stepTolerance = 1e-6;
const projections = new Map([
  [8088, proj4('EPSG:4326', '+proj=lcc +lat_0=65 +lon_0=-19 +lat_1=64.25 +lat_2=65.75 +x_0=2700000 +y_0=300000 +ellps=GRS80 +towgs84=0,0,0 +units=m +no_defs')],
  [25832, proj4('EPSG:4326', '+proj=utm +zone=32 +ellps=GRS80 +towgs84=0,0,0 +units=m +no_defs')],
  [25833, proj4('EPSG:4326', '+proj=utm +zone=33 +ellps=GRS80 +towgs84=0,0,0 +units=m +no_defs')],
]);

interface IndexBounds {
  westBin: number;
  southBin: number;
  binWidth: number;
  binHeight: number;
}

interface Level {
  id: string;
  resolution: number;
}

interface ProjectedOptions {
  manifestId: string;
  index: IndexBounds;
  levels: readonly Level[];
  horizontalCodes: readonly number[];
  producer: string;
  useLayerMetadata?: boolean;
}

const projectedDatasets = {
  germany: {
    manifestId: 'de-dgm', index: { westBin: 50, southBin: 470, binWidth: 110, binHeight: 90 },
    levels: [{ id: 'de-dgm025', resolution: 0.25 }, { id: 'de-dgm1', resolution: 1 }],
    horizontalCodes: [25832, 25833], producer: 'German state surveying authorities',
  },
  iceland: {
    manifestId: 'is-dem', index: { westBin: -270, southBin: 620, binWidth: 150, binHeight: 60 },
    levels: [{ id: 'is-dem', resolution: 10 }],
    horizontalCodes: [8088], producer: 'Natural Science Institute of Iceland', useLayerMetadata: true,
  },
} satisfies Record<string, ProjectedOptions>;

interface Layer {
  id: string;
  resolution: number;
  verticalDatum: string;
  producer: string;
  attribution: string;
  priority: number;
}

interface Manifest {
  layers: Map<string, Layer>;
  coverage: Uint8Array;
  rasters?: Raster[];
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

function parseManifest(value: unknown, release: string, options: ProjectedOptions): Manifest {
  if (!isRecord(value) || value.schema !== 1 || value.dataset !== options.manifestId || value.release !== release ||
      !Array.isArray(value.layers) || value.layers.length === 0 || value.layers.length > maxLayerCount ||
      typeof value.coverage !== 'string') {
    throw new Error('Invalid projected terrain manifest');
  }
  const layers = new Map<string, Layer>();
  for (const [priority, layer] of value.layers.entries()) {
    if (!isRecord(layer) || typeof layer.id !== 'string' || !RELEASE_PATTERN.test(layer.id) || layers.has(layer.id) ||
        typeof layer.resolution !== 'number' || !options.levels.some(({ resolution }) => resolution === layer.resolution) ||
        typeof layer.verticalDatum !== 'string' ||
        !/^(?:source-defined|EPSG:[1-9]\d{0,7})$/.test(layer.verticalDatum) ||
        typeof layer.producer !== 'string' || !layer.producer || typeof layer.attribution !== 'string' || !layer.attribution) {
      throw new Error('Invalid projected terrain layer');
    }
    const { id, resolution, verticalDatum, producer, attribution } = layer;
    layers.set(id, { id, resolution, verticalDatum, producer, attribution, priority });
  }
  const coverage = Uint8Array.from(atob(value.coverage), (character) => character.charCodeAt(0));
  if (coverage.length !== Math.ceil(options.index.binWidth * options.index.binHeight / 8) || !coverage.some((byte) => byte !== 0)) {
    throw new Error('Invalid projected terrain coverage');
  }
  return { layers, coverage, rasters: value.rasters === undefined ? undefined : parseIndex(value, layers) };
}

function parseIndex(value: unknown, layers: Map<string, Layer>): Raster[] {
  if (!isRecord(value) || !Array.isArray(value.rasters) || value.rasters.length === 0) {
    throw new Error('Invalid projected terrain index');
  }
  const seen = new Set<string>();
  const rasters = value.rasters.map((entry: unknown): Raster => {
    if (!Array.isArray(entry) || entry.length !== 8) throw new Error('Invalid projected terrain index entry');
    const [layerId, member, west, south, east, north, width, height] = entry as unknown[];
    const layer = typeof layerId === 'string' ? layers.get(layerId) : undefined;
    if (!layer || typeof member !== 'number' || !Number.isSafeInteger(member) || member < 0 ||
        typeof width !== 'number' || !Number.isSafeInteger(width) || width < 1 || width > maxRasterDimension ||
        typeof height !== 'number' || !Number.isSafeInteger(height) || height < 1 || height > maxRasterDimension ||
        typeof west !== 'number' || typeof south !== 'number' || typeof east !== 'number' || typeof north !== 'number' ||
        ![west, south, east, north].every(Number.isFinite) || west < -180 || east > 180 || west >= east ||
        south < -90 || north > 90 || south >= north) {
      throw new Error('Invalid projected terrain raster entry');
    }
    const key = `${layer.id}/${member}`;
    if (seen.has(key)) throw new Error('Duplicate projected terrain raster entry');
    seen.add(key);
    return { layer, member, west, south, east, north, width, height };
  });
  return rasters.sort((a, b) => a.layer.priority - b.layer.priority || a.member - b.member);
}

function binFor({ latitude, longitude }: Location, { westBin, southBin, binWidth, binHeight }: IndexBounds) {
  const x = Math.floor(longitude * 10) - westBin;
  const y = Math.floor(latitude * 10) - southBin;
  if (x >= 0 && x < binWidth && y >= 0 && y < binHeight) return { x, y };
  return undefined;
}

function rastersAt(rasters: Raster[], { longitude, latitude }: Location) {
  return rasters.filter(({ west, south, east, north }) =>
    longitude >= west && longitude <= east && latitude >= south && latitude <= north);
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

export class ProjectedTerrain {
  readonly release: string;
  private readonly options: ProjectedOptions;
  private manifest?: Manifest;
  private readonly indexes = new Map<string, Raster[]>();
  private readonly headers = new Map<string, PackedRasterHeader>();
  private readonly tiles = new TerrainTileCache(32);

  constructor(dataset: keyof typeof projectedDatasets, release: string) {
    if (!RELEASE_PATTERN.test(release)) throw new Error('Invalid projected terrain release configuration');
    this.options = projectedDatasets[dataset];
    this.release = release;
  }

  sources(): TerrainSource[] {
    return this.options.levels.map((level) => ({
      resolution: level.resolution,
      metadata: async (storage) => {
        const { layers } = await this.getManifest(storage);
        const matching = [...layers.values()].filter((layer) => layer.resolution === level.resolution);
        return matching.length ? this.dataset(level, matching) : null;
      },
      sample: (locations, storage) => this.sample(level, locations, storage),
    }));
  }

  private dataset({ id, resolution }: Level, layers?: Layer[]): DatasetMetadata {
    const layer = this.options.useLayerMetadata && layers?.length === 1 ? layers[0] : undefined;
    return {
      id, release: this.release, source: 'Mapterhorn', producer: layer?.producer ?? this.options.producer,
      resolution, verticalDatum: layer?.verticalDatum ?? 'source-defined', scope: 'national',
      attribution: layer?.attribution ?? 'https://mapterhorn.com/attribution/',
      sources: layers?.map(({ id, producer, attribution, verticalDatum }) => ({ id, producer, attribution, verticalDatum })),
    };
  }

  private async getManifest(storage: TerrainStorage) {
    this.manifest ??= parseManifest(await storage.readManifest(this.release), this.release, this.options);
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
      if (length > maxHeaderBytes) throw new Error('Projected terrain raster index is too large');
      const { header, size } = await storage.readHeader(key, length);
      result = readPackedHeader(header, size, maxRasterDimension, projectedMagic);
      if (result.width !== raster.width || result.height !== raster.height ||
          Math.abs(result.xStep - raster.layer.resolution) > stepTolerance ||
          Math.abs(result.yStep - raster.layer.resolution) > stepTolerance ||
          !this.options.horizontalCodes.includes(result.referenceCode) || !projections.has(result.referenceCode)) {
        throw new Error('Invalid projected terrain raster grid');
      }
    }
    return remember(this.headers, key, result, headerCacheSize);
  }

  private async sample(level: Level, locations: Location[], storage: TerrainStorage) {
    const { resolution } = level;
    const dataset = this.dataset(level);
    const elevations: (number | null)[] = locations.map(() => null);
    const verticalDatums: (string | undefined)[] = [];
    const provenance: (TerrainProvenance | undefined)[] = [];
    const bounds = this.options.index;
    const bins = locations.map((location) => binFor(location, bounds));
    if (!bins.some(Boolean)) return { dataset, elevations };

    const manifest = await this.getManifest(storage);
    if (![...manifest.layers.values()].some((layer) => layer.resolution === resolution)) return { dataset, elevations };

    const indexes = new Map<string, number[]>();
    const candidates: Raster[][] = locations.map(() => []);
    const inlineRasters = manifest.rasters?.filter((raster) => raster.layer.resolution === resolution);
    for (const [index, bin] of bins.entries()) {
      if (!bin) continue;
      const bit = bin.y * bounds.binWidth + bin.x;
      if ((manifest.coverage[bit >> 3] & (1 << (bit & 7))) === 0) continue;
      if (inlineRasters) {
        candidates[index] = rastersAt(inlineRasters, locations[index]);
        continue;
      }
      const key = `${this.release}/index/${bin.y}/${bin.x}.json`;
      const points = indexes.get(key) ?? [];
      points.push(index);
      indexes.set(key, points);
    }

    await forEachTile(indexes, async (key, points) => {
      const rasters = (await this.getIndex(key, manifest, storage)).filter((raster) => raster.layer.resolution === resolution);
      for (const index of points) candidates[index] = rastersAt(rasters, locations[index]);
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
