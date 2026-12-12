import proj4 from 'proj4';
import type { Converter } from 'proj4';
import { BRITISH_NATIONAL_GRID, projectOstn15 } from './ostn15.ts';
import { PACKED_HEADER_BYTES, readPackedHeader } from './packed-raster.ts';
import type { PackedRasterHeader, RasterGrid } from './packed-raster.ts';
import { NATIVE_TILE_BYTES, NATIVE_TILE_SIZE, nativeRasterHeaderLength, parseNativeArchive, readNativeRasterHeader } from './native-raster.ts';
import type { NativeArchive, NativeRasterHeader } from './native-raster.ts';
import { forEachTile, isRecord, readCell, RELEASE_PATTERN, TerrainTileCache, TILE_SIZE } from './terrain.ts';
import type { DatasetMetadata, Location, TerrainProvenance, TerrainSource, TerrainStorage, TileRange } from './terrain.ts';

const maxRasterDimension = 65_535;
const maxHeaderBytes = 300_000;
const maxLayerCount = 256;
const maxProjectionCount = 256;
const indexCacheSize = 16;
const headerCacheSize = 32;
const blockCells = TILE_SIZE * TILE_SIZE;
const projectedMagic = 0x47333044; // G30D stores the four Float32 bytes in separate planes.
const pixelTolerance = 1e-8;
const stepTolerance = 1e-6;
const subdivisions = 10;
const verticalDatumPattern = /^(?:source-defined|EPSG:[1-9]\d{0,7})$/;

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
  projections?: Readonly<Record<number, string>>;
  producer: string;
  useLayerMetadata?: boolean;
  regional?: boolean;
}

const projectedDatasets = {
  germany: {
    manifestId: 'de-dgm', index: { westBin: 50, southBin: 470, binWidth: 110, binHeight: 90 },
    levels: [{ id: 'de-dgm025', resolution: 0.25 }, { id: 'de-dgm1', resolution: 1 }],
    projections: {
      25832: '+proj=utm +zone=32 +ellps=GRS80 +towgs84=0,0,0 +units=m +no_defs',
      25833: '+proj=utm +zone=33 +ellps=GRS80 +towgs84=0,0,0 +units=m +no_defs',
    },
    producer: 'German state surveying authorities',
  },
  iceland: {
    manifestId: 'is-dem', index: { westBin: -270, southBin: 620, binWidth: 150, binHeight: 60 },
    levels: [{ id: 'is-dem', resolution: 10 }],
    projections: { 8088: '+proj=lcc +lat_0=65 +lon_0=-19 +lat_1=64.25 +lat_2=65.75 +x_0=2700000 +y_0=300000 +ellps=GRS80 +towgs84=0,0,0 +units=m +no_defs' },
    producer: 'Natural Science Institute of Iceland', useLayerMetadata: true,
  },
  regional: {
    manifestId: 'mapterhorn-regional', index: { westBin: -180, southBin: -90, binWidth: 360, binHeight: 180 },
    levels: [],
    producer: 'Regional surveying authorities', regional: true,
  },
} satisfies Record<string, ProjectedOptions>;

interface Layer {
  id: string;
  resolution: number;
  resolutions: number[];
  verticalDatum: string;
  producer: string;
  attribution: string;
  priority: number;
  rasterRelease: string;
  nativeArchive?: NativeArchive;
  packedMembers?: ReadonlySet<number>;
  name?: string;
  region?: string;
  license?: string;
}

interface Projection {
  label: string;
  definition: string;
  geographic: boolean;
  converter?: Converter;
}

interface Manifest {
  layers: Map<string, Layer>;
  coverage: Map<number, Uint8Array>;
  projections: Map<number, Projection>;
  rasters?: Raster[];
}

interface Raster {
  layer: Layer;
  member: number;
  nativeArchive?: NativeArchive;
  west: number;
  south: number;
  east: number;
  north: number;
  width: number;
  height: number;
  verticalDatum: string;
  valueScale: number;
  valueOffset: number;
  rowRotation: number;
  columnRotation: number;
  resolution: number;
  surveyYear?: number;
}

type RasterIndex = { rasters: Raster[] } | { children: Uint8Array };
type ProjectedRasterHeader = PackedRasterHeader | NativeRasterHeader;

interface RasterGroup {
  raster: Raster;
  points: number[];
}

interface BlockGroup {
  key: string;
  range: TileRange;
  verticalDatum: string;
  provenance: TerrainProvenance;
  valueScale: number;
  valueOffset: number;
  points: { index: number; cellIndex: number }[];
  native?: { archive: NativeArchive; nodata: number };
}

function parseManifest(value: unknown, release: string, options: ProjectedOptions): Manifest {
  if (!isRecord(value) || value.schema !== 1 || value.dataset !== options.manifestId || value.release !== release ||
      !Array.isArray(value.layers) || value.layers.length === 0 || value.layers.length > maxLayerCount ||
      (options.regional && (value.scope !== 'regional' || !isRecord(value.coverage)))) {
    throw new Error('Invalid projected terrain manifest');
  }
  const layers = new Map<string, Layer>();
  for (const [position, layer] of value.layers.entries()) {
    if (!isRecord(layer) || typeof layer.id !== 'string' || !RELEASE_PATTERN.test(layer.id) || layers.has(layer.id) ||
        !validResolution(layer.resolution) || (!options.regional && !options.levels.some(({ resolution }) => resolution === layer.resolution)) ||
        typeof layer.verticalDatum !== 'string' || !verticalDatumPattern.test(layer.verticalDatum) ||
        typeof layer.producer !== 'string' || !layer.producer || typeof layer.attribution !== 'string' || !layer.attribution) {
      throw new Error('Invalid projected terrain layer');
    }
    const { id, resolution, verticalDatum, producer, attribution } = layer;
    const resolutions = options.regional ? layer.resolutions ?? [resolution] : [resolution];
    const priority = options.regional ? layer.priority ?? position : position;
    const rasterRelease = options.regional ? layer.rasterRelease : release;
    if (!Array.isArray(resolutions) || !resolutions.length || resolutions.length > 32 || !resolutions.every(validResolution) ||
        typeof priority !== 'number' || !Number.isSafeInteger(priority) || priority < 0 ||
        typeof rasterRelease !== 'string' || !RELEASE_PATTERN.test(rasterRelease)) {
      throw new Error('Invalid projected terrain layer resolution, priority or storage release');
    }
    const nativeArchive = options.regional && layer.nativeArchive !== undefined
      ? parseNativeArchive(layer.nativeArchive, id, rasterRelease) : undefined;
    let packedMembers: Set<number> | undefined;
    if (layer.packedMembers !== undefined) {
      if (!nativeArchive || !Array.isArray(layer.packedMembers) || !layer.packedMembers.length) {
        throw new Error('Invalid regional packed member list');
      }
      packedMembers = new Set<number>();
      let previous = -1;
      for (const member of layer.packedMembers) {
        if (typeof member !== 'number' || !Number.isSafeInteger(member) || member <= previous) {
          throw new Error('Invalid regional packed member ID');
        }
        packedMembers.add(member);
        previous = member;
      }
    }
    layers.set(id, {
      id, resolution, resolutions, verticalDatum, producer, attribution, priority, rasterRelease, nativeArchive, packedMembers,
      name: typeof layer.name === 'string' ? layer.name : undefined,
      region: typeof layer.region === 'string' ? layer.region : undefined,
      license: typeof layer.license === 'string' ? layer.license : undefined,
    });
  }
  const cells = options.index.binWidth * options.index.binHeight;
  const commonCoverage = options.regional ? undefined : parseCoverage(value.coverage, cells);
  const coverage = new Map<number, Uint8Array>();
  const regionalCoverage = isRecord(value.coverage) ? value.coverage : undefined;
  const resolutions = new Set([...layers.values()].flatMap((layer) => layer.resolutions));
  if (resolutions.size > 64) throw new Error('Too many projected terrain resolution bands');
  for (const resolution of resolutions) {
    coverage.set(resolution, commonCoverage ?? parseCoverage(regionalCoverage?.[resolution], cells));
  }
  const projections = parseProjections(value.projections, options);
  const rasters = value.rasters === undefined ? undefined : parseRasters(value.rasters, layers, Boolean(options.regional));
  return { layers, coverage, projections, rasters };
}

function validResolution(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function parseCoverage(value: unknown, cells: number) {
  if (typeof value !== 'string') throw new Error('Invalid projected terrain coverage');
  const coverage = Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
  if (coverage.length !== Math.ceil(cells / 8) || !coverage.some((byte) => byte !== 0)) {
    throw new Error('Invalid projected terrain coverage');
  }
  return coverage;
}

function parseProjections(value: unknown, options: ProjectedOptions) {
  const projections = new Map<number, Projection>();
  if (options.projections) {
    for (const [code, definition] of Object.entries(options.projections)) {
      projections.set(Number(code), { definition, label: `EPSG:${code}`, geographic: false });
    }
    return projections;
  }

  if (!isRecord(value)) throw new Error('Missing regional raster projections');
  const entries = Object.entries(value);
  if (!entries.length || entries.length > maxProjectionCount) throw new Error('Invalid regional raster projection count');
  for (const [code, projection] of entries) {
    if (!/^[1-9]\d{0,7}$/.test(code) || !isRecord(projection) || typeof projection.geographic !== 'boolean' ||
        typeof projection.definition !== 'string' || !projection.definition.trim() || projection.definition.length > 4_096 ||
        (projection.crs !== undefined && (typeof projection.crs !== 'string' || !projection.crs))) {
      throw new Error('Invalid regional raster projection');
    }
    projections.set(Number(code), {
      definition: projection.definition, label: projection.crs ?? `EPSG:${code}`, geographic: projection.geographic,
    });
  }
  return projections;
}

function parseRasters(value: unknown, layers: Map<string, Layer>, regional: boolean): Raster[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('Invalid projected terrain index');
  }
  const seen = new Set<string>();
  const rasters = value.map((entry: unknown): Raster => {
    if (!Array.isArray(entry) || (regional ? entry.length < 8 || entry.length > 15 : entry.length !== 8)) {
      throw new Error('Invalid projected terrain index entry');
    }
    const [layerId, member, west, south, east, north, width, height, datum, scale, offset, b, d, sampleResolution, year] = entry as unknown[];
    const layer = typeof layerId === 'string' ? layers.get(layerId) : undefined;
    if (!layer || typeof member !== 'number' || !Number.isSafeInteger(member) || member < 0 ||
        typeof width !== 'number' || !Number.isSafeInteger(width) || width < 1 || width > maxRasterDimension ||
        typeof height !== 'number' || !Number.isSafeInteger(height) || height < 1 || height > maxRasterDimension ||
        typeof west !== 'number' || typeof south !== 'number' || typeof east !== 'number' || typeof north !== 'number' ||
        ![west, south, east, north].every(Number.isFinite) || west < -180 || west > 180 || east < -180 || east > 180 ||
        west === east || (!regional && west > east) ||
        south < -90 || north > 90 || south >= north) {
      throw new Error('Invalid projected terrain raster entry');
    }
    const verticalDatum = datum ?? layer.verticalDatum;
    const valueScale = scale ?? 1;
    const valueOffset = offset ?? 0;
    const rowRotation = b ?? 0;
    const columnRotation = d ?? 0;
    const resolution = sampleResolution ?? layer.resolution;
    if (typeof verticalDatum !== 'string' || !verticalDatumPattern.test(verticalDatum) ||
        typeof valueScale !== 'number' || !Number.isFinite(valueScale) || valueScale === 0 ||
        typeof valueOffset !== 'number' || !Number.isFinite(valueOffset)) {
      throw new Error('Invalid regional raster vertical reference');
    }
    if (typeof rowRotation !== 'number' || !Number.isFinite(rowRotation) ||
        typeof columnRotation !== 'number' || !Number.isFinite(columnRotation) ||
        !validResolution(resolution) || !layer.resolutions.includes(resolution)) {
      throw new Error('Invalid regional raster affine or resolution');
    }
    const surveyYear = year ?? undefined;
    if (surveyYear !== undefined && (typeof surveyYear !== 'number' || !Number.isInteger(surveyYear) ||
        surveyYear < 1900 || surveyYear > 2100)) {
      throw new Error('Invalid regional raster survey year');
    }
    const key = `${layer.id}/${member}`;
    if (seen.has(key)) throw new Error('Duplicate projected terrain raster entry');
    seen.add(key);
    return {
      layer, member, west, south, east, north, width, height, verticalDatum, valueScale, valueOffset,
      nativeArchive: layer.packedMembers?.has(member) ? undefined : layer.nativeArchive,
      rowRotation, columnRotation, resolution, surveyYear,
    };
  });
  return rasters.sort((a, b) => a.layer.priority - b.layer.priority ||
    a.layer.id.localeCompare(b.layer.id) || a.member - b.member);
}

function canonicalLongitude(longitude: number) {
  return longitude === 180 ? -180 : longitude;
}

function binFor({ latitude, longitude }: Location, { index, regional }: ProjectedOptions) {
  const { westBin, southBin, binWidth, binHeight } = index;
  const x = Math.floor(regional ? canonicalLongitude(longitude) : longitude * subdivisions) - westBin;
  const y = (regional ? Math.min(89, Math.floor(latitude)) : Math.floor(latitude * subdivisions)) - southBin;
  if (x >= 0 && x < binWidth && y >= 0 && y < binHeight) return { x, y, west: x + westBin, south: y + southBin };
  return undefined;
}

function childFor({ latitude, longitude }: Location) {
  const x = Math.floor(canonicalLongitude(longitude) * subdivisions);
  const y = Math.min(90 * subdivisions - 1, Math.floor(latitude * subdivisions));
  return { x: x - Math.floor(x / subdivisions) * subdivisions, y: y - Math.floor(y / subdivisions) * subdivisions };
}

function hasBit(coverage: Uint8Array, bit: number) {
  return (coverage[bit >> 3] & (1 << (bit & 7))) !== 0;
}

function eastwardDistance(easting: number, header: RasterGrid, geographic: boolean, rowRotation: number) {
  const distance = easting - header.originWest;
  if (!geographic) return distance;
  const westShift = Math.min(0, header.height * rowRotation);
  const relative = distance - westShift;
  if (relative >= -header.xStep * pixelTolerance && relative < 360) return distance;
  return distance - Math.floor(relative / 360) * 360;
}

function rastersAt(rasters: Raster[], { longitude, latitude }: Location) {
  const lon = canonicalLongitude(longitude);
  return rasters.filter(({ west, south, east, north }) => latitude >= south && latitude <= north &&
    (west < east ? lon >= west && lon <= east : lon >= west || lon <= east));
}

function usgsSurvey(raster: Raster) {
  return raster.layer.id.startsWith('us1');
}

function preferNewerSurveys(rasters: Raster[]) {
  if (rasters.length < 2) return rasters;
  const surveys = rasters.filter(usgsSurvey);
  if (surveys.length < 2) return rasters;
  surveys.sort((a, b) => (b.surveyYear ?? 0) - (a.surveyYear ?? 0));
  let next = 0;
  return rasters.map((raster) => usgsSurvey(raster) ? surveys[next++] : raster);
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
  private readonly pendingManifests = new WeakMap<TerrainStorage, Promise<Manifest>>();
  private readonly indexes = new Map<string, RasterIndex>();
  private readonly headers = new Map<string, ProjectedRasterHeader>();
  private readonly tiles = new TerrainTileCache(32);

  constructor(dataset: keyof typeof projectedDatasets, release: string) {
    if (!RELEASE_PATTERN.test(release)) throw new Error('Invalid projected terrain release configuration');
    this.options = projectedDatasets[dataset];
    this.release = release;
  }

  sources(levels: readonly Level[] = this.options.levels): TerrainSource[] {
    return levels.map((level) => ({
      resolution: level.resolution,
      metadata: async (storage) => {
        const { layers } = await this.getManifest(storage);
        const matching = [...layers.values()].filter((layer) => layer.resolutions.includes(level.resolution));
        return matching.length ? this.dataset(level, matching) : null;
      },
      sample: (locations, storage) => this.sample(level, locations, storage),
    }));
  }

  async regionalSources(storage: TerrainStorage) {
    const { coverage } = await this.getManifest(storage);
    return this.sources([...coverage.keys()].map((resolution) => ({
      id: `mapterhorn-${String(resolution).replace('.', '-')}m`,
      resolution,
    })));
  }

  private dataset({ id, resolution }: Level, layers?: Layer[]): DatasetMetadata {
    const layer = this.options.useLayerMetadata && layers?.length === 1 ? layers[0] : undefined;
    return {
      id, release: this.release, source: 'Mapterhorn', producer: layer?.producer ?? this.options.producer,
      resolution, verticalDatum: layer?.verticalDatum ?? 'source-defined', scope: this.options.regional ? 'regional' : 'national',
      attribution: layer?.attribution ?? 'https://mapterhorn.com/attribution/',
      sources: layers?.map(({ id, producer, attribution, verticalDatum, name, region, license }) =>
        ({ id, producer, attribution, verticalDatum, name, region, license })),
    };
  }

  private async getManifest(storage: TerrainStorage) {
    if (this.manifest) return this.manifest;
    let pending = this.pendingManifests.get(storage);
    if (!pending) {
      // Share reads across levels within the request that owns the Worker I/O.
      pending = storage.readManifest(this.release).then((value) =>
        this.manifest = parseManifest(value, this.release, this.options));
      this.pendingManifests.set(storage, pending);
    }
    return pending;
  }

  private async getIndex(key: string, manifest: Manifest, storage: TerrainStorage, allowChildren = false) {
    let index = this.indexes.get(key);
    if (!index) {
      const value = await storage.readIndex(key);
      if (!isRecord(value)) throw new Error('Invalid projected terrain index');
      index = allowChildren && value.children !== undefined
        ? { children: parseCoverage(value.children, subdivisions ** 2) }
        : { rasters: parseRasters(value.rasters, manifest.layers, Boolean(this.options.regional)) };
    }
    return remember(this.indexes, key, index, indexCacheSize);
  }

  private async getHeader(key: string, raster: Raster, manifest: Manifest, storage: TerrainStorage) {
    let result = this.headers.get(key);
    if (!result) {
      const { width, height, nativeArchive } = raster;
      const length = nativeArchive ? nativeRasterHeaderLength(width, height)
        : PACKED_HEADER_BYTES + (Math.ceil(width / TILE_SIZE) * Math.ceil(height / TILE_SIZE) + 1) * 4;
      if (length > maxHeaderBytes) throw new Error('Projected terrain raster index is too large');
      const { header, size } = await storage.readHeader(key, length);
      result = nativeArchive ? readNativeRasterHeader(header, size, maxRasterDimension, nativeArchive)
        : readPackedHeader(header, size, maxRasterDimension, projectedMagic);
    }
    if (result.width !== raster.width || result.height !== raster.height || !manifest.projections.has(result.referenceCode) ||
        (!this.options.regional && (Math.abs(result.xStep - raster.layer.resolution) > stepTolerance ||
          Math.abs(result.yStep - raster.layer.resolution) > stepTolerance))) {
      throw new Error('Invalid projected terrain raster grid');
    }
    return remember(this.headers, key, result, headerCacheSize);
  }

  private async sample(level: Level, locations: Location[], storage: TerrainStorage) {
    const { resolution } = level;
    const dataset = this.dataset(level);
    const elevations: (number | null)[] = locations.map(() => null);
    const verticalDatums: (string | undefined)[] = [];
    const provenance: (TerrainProvenance | undefined)[] = [];
    const bins = locations.map((location) => binFor(location, this.options));
    if (!bins.some(Boolean)) return { dataset, elevations };

    const manifest = await this.getManifest(storage);
    const coverage = manifest.coverage.get(resolution);
    if (!coverage) return { dataset, elevations };

    const candidates: Raster[][] = locations.map(() => []);
    const indexes = new Map<string, number[]>();
    const children = new Map<string, number[]>();
    const assignRasters = (rasters: Raster[], points: number[]) => {
      const matching = rasters.filter((raster) => raster.resolution === resolution);
      for (const index of points) candidates[index] = preferNewerSurveys(rastersAt(matching, locations[index]));
    };
    for (const [index, bin] of bins.entries()) {
      if (!bin) continue;
      if (!hasBit(coverage, bin.y * this.options.index.binWidth + bin.x)) continue;
      if (manifest.rasters) {
        assignRasters(manifest.rasters, [index]);
        continue;
      }
      const binPath = this.options.regional ? `${bin.south}/${bin.west}` : `${bin.y}/${bin.x}`;
      const key = `${this.release}/index/${binPath}`;
      const points = indexes.get(key) ?? [];
      points.push(index);
      indexes.set(key, points);
    }

    await forEachTile(indexes, async (key, points) => {
      const index = await this.getIndex(`${key}.json`, manifest, storage, Boolean(this.options.regional));
      if ('rasters' in index) {
        assignRasters(index.rasters, points);
        return;
      }
      for (const point of points) {
        const { x, y } = childFor(locations[point]);
        if (!hasBit(index.children, y * subdivisions + x)) continue;
        const childKey = `${key}/${y}/${x}.json`;
        const group = children.get(childKey) ?? [];
        group.push(point);
        children.set(childKey, group);
      }
    });
    await forEachTile(children, async (key, points) => {
      const index = await this.getIndex(key, manifest, storage);
      if (!('rasters' in index)) throw new Error('Invalid projected terrain child index');
      assignRasters(index.rasters, points);
    });

    const projected = new Map<number, (number[] | Promise<number[] | undefined> | undefined)[]>();
    const sample = new DataView(new ArrayBuffer(4));
    for (let attempt = 0; ; attempt++) {
      const groups = new Map<string, RasterGroup>();
      for (const [index, rasters] of candidates.entries()) {
        if (elevations[index] !== null || attempt >= rasters.length) continue;
        const raster = rasters[attempt];
        const extension = raster.nativeArchive ? 'g30l' : 'g30';
        const key = `${raster.layer.rasterRelease}/rasters/${raster.layer.id}/${raster.member}.${extension}`;
        const group = groups.get(key) ?? { raster, points: [] };
        group.points.push(index);
        groups.set(key, group);
      }
      if (!groups.size) break;

      const blocks = new Map<string, BlockGroup>();
      await forEachTile(groups, async (key, { raster, points }) => {
        const header = await this.getHeader(key, raster, manifest, storage);
        const epsg = header.referenceCode;
        const coordinates = projected.get(epsg) ?? [];
        projected.set(epsg, coordinates);
        const projection = manifest.projections.get(epsg)!;
        const converter = epsg === BRITISH_NATIONAL_GRID ? undefined
          : (projection.converter ??= proj4('EPSG:4326', projection.definition));
        const source = { sourceId: raster.layer.id, horizontalCrs: projection.label };
        const { rowRotation, columnRotation, verticalDatum, valueScale, valueOffset } = raster;
        const nativeTile = raster.nativeArchive && 'nodata' in header
          ? { archive: raster.nativeArchive, nodata: header.nodata } : undefined;
        const tileSize = 'memberOffset' in header ? NATIVE_TILE_SIZE : TILE_SIZE;
        const determinant = header.xStep * header.yStep + rowRotation * columnRotation;
        if (!Number.isFinite(determinant) || determinant <= 0) throw new Error('Invalid projected terrain affine');
        for (const index of points) {
          const { longitude, latitude } = locations[index];
          const point = coordinates[index] ??= converter ? converter.forward([canonicalLongitude(longitude), latitude])
            : projectOstn15(longitude, latitude, storage);
          const native = Array.isArray(point) ? point : await point;
          if (!native) continue;
          const [easting, northing] = native;
          if (!Number.isFinite(easting) || !Number.isFinite(northing)) continue;
          const dx = eastwardDistance(easting, header, projection.geographic, rowRotation);
          const dy = northing - header.originNorth;
          const x = Math.floor((dx * header.yStep + dy * rowRotation) / determinant + pixelTolerance);
          const y = Math.floor((dx * columnRotation - dy * header.xStep) / determinant + pixelTolerance);
          // A geographic index bounding box is broader than the projected raster footprint.
          if (x < 0 || x >= header.width || y < 0 || y >= header.height) continue;

          const block = Math.floor(y / tileSize) * header.columns + Math.floor(x / tileSize);
          const relativeOffset = header.offsets[block];
          const length = 'lengths' in header ? header.lengths[block] : header.offsets[block + 1] - relativeOffset;
          if (!length) continue;
          const offset = 'memberOffset' in header ? header.memberOffset + relativeOffset : relativeOffset;
          const blockKey = `${key}/${block}`;
          const group = blocks.get(blockKey) ?? {
            key, range: { offset, length }, points: [], verticalDatum, valueScale, valueOffset, provenance: source, native: nativeTile,
          };
          const cellIndex = (y % tileSize) * tileSize + x % tileSize;
          group.points.push({ index, cellIndex });
          blocks.set(blockKey, group);
        }
      });

      await forEachTile(blocks, async (blockKey, { key, range, points, verticalDatum, provenance: source, valueScale, valueOffset, native }) => {
        const tile = native ? await this.tiles.getOrLoad(blockKey, NATIVE_TILE_BYTES,
          () => storage.readNativeTile(native.archive, range, native.nodata))
          : await this.tiles.get(key, storage, range);
        for (const { index, cellIndex } of points) {
          if (native) {
            const byteOffset = cellIndex * Float32Array.BYTES_PER_ELEMENT;
            if (valueScale === 1 && valueOffset === 0) {
              elevations[index] = readCell(tile, byteOffset);
            } else {
              // The packed importer applies scale and offset before storing a Float32 sample.
              sample.setFloat32(0, tile.getFloat32(byteOffset, true) * valueScale + valueOffset, true);
              elevations[index] = readCell(sample, 0);
            }
          } else {
            for (let byte = 0; byte < 4; byte++) sample.setUint8(byte, tile.getUint8(cellIndex + byte * blockCells));
            elevations[index] = readCell(sample, 0, valueScale, valueOffset);
          }
          verticalDatums[index] = verticalDatum;
          provenance[index] = source;
        }
      });
    }
    return { dataset, elevations, verticalDatums, provenance };
  }
}
