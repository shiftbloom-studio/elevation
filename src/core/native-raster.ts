import { readRasterGrid } from './packed-raster.ts';
import type { RasterGrid } from './packed-raster.ts';
import { isRecord } from './terrain.ts';

export const NATIVE_TILE_SIZE = 512;
export const NATIVE_TILE_BYTES = NATIVE_TILE_SIZE ** 2 * Float32Array.BYTES_PER_ELEMENT;
export const NATIVE_TILE_MAX_COMPRESSED_BYTES = 1_200_000;
const nativeHeaderBytes = 72;
const nativeBlockRangeBytes = 12;

export interface NativeArchive {
  key: string;
  etag: string;
  size: number;
}

export interface NativeRasterHeader extends RasterGrid {
  columns: number;
  memberOffset: number;
  nodata: number;
  offsets: Float64Array;
  lengths: Uint32Array;
}

export function parseNativeArchive(value: unknown, sourceId: string, release: string): NativeArchive {
  if (!isRecord(value) || typeof value.key !== 'string' || typeof value.etag !== 'string' ||
      typeof value.size !== 'number' || !Number.isSafeInteger(value.size) || value.size < 1 ||
      !/^"[a-f0-9]{32}(?:-[1-9]\d*)?"$/.test(value.etag)) {
    throw new Error('Invalid regional native archive');
  }
  const match = /^sources\/([a-z0-9]{2,30})\/([a-f0-9]{32})\.tar$/.exec(value.key);
  if (match?.[1] !== sourceId || release !== `mh-${sourceId}-${match[2].slice(0, 12)}-native`) {
    throw new Error('Regional native archive does not match its release');
  }
  return { key: value.key, etag: value.etag, size: value.size };
}

export function nativeRasterHeaderLength(width: number, height: number) {
  return nativeHeaderBytes + Math.ceil(width / NATIVE_TILE_SIZE) *
    Math.ceil(height / NATIVE_TILE_SIZE) * nativeBlockRangeBytes;
}

export function readNativeRasterHeader(header: DataView, size: number, maxDimension: number, archive: NativeArchive): NativeRasterHeader {
  const grid = readRasterGrid(header, maxDimension, 0x4733304c);
  const columns = Math.ceil(grid.width / NATIVE_TILE_SIZE);
  const blocks = columns * Math.ceil(grid.height / NATIVE_TILE_SIZE);
  const length = nativeRasterHeaderLength(grid.width, grid.height);
  if (header.byteLength !== length || size !== length || header.getUint32(40, true) !== length) {
    throw new Error('Invalid native raster header length');
  }
  const memberOffset = Number(header.getBigUint64(48, true));
  const memberBytes = Number(header.getBigUint64(56, true));
  const nodata = header.getFloat64(64, true);
  if (!Number.isSafeInteger(memberOffset) || !Number.isSafeInteger(memberBytes) ||
      memberOffset < 512 || memberOffset % 512 !== 0 || memberBytes < 16 || memberBytes > archive.size - memberOffset ||
      (!Number.isNaN(nodata) && (!Number.isFinite(nodata) || Math.fround(nodata) !== nodata))) {
    throw new Error('Invalid native raster archive member');
  }
  const offsets = new Float64Array(blocks);
  const lengths = new Uint32Array(blocks);
  for (let index = 0; index < blocks; index++) {
    const position = nativeHeaderBytes + index * nativeBlockRangeBytes;
    const offset = Number(header.getBigUint64(position, true));
    const count = header.getUint32(position + 8, true);
    if ((!count && offset !== 0) || (count && (!Number.isSafeInteger(offset) || offset < 16 ||
        count > NATIVE_TILE_MAX_COMPRESSED_BYTES || count > memberBytes - offset))) {
      throw new Error('Invalid native raster block range');
    }
    offsets[index] = offset;
    lengths[index] = count;
  }
  return { ...grid, columns, memberOffset, nodata, offsets, lengths };
}
