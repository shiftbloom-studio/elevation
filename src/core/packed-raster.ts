import { TILE_MAX_COMPRESSED_BYTES, TILE_SIZE } from './terrain.ts';

export const PACKED_HEADER_BYTES = 48;

export interface RasterGrid {
  width: number;
  height: number;
  originWest: number;
  originNorth: number;
  xStep: number;
  yStep: number;
  referenceCode: number;
}

export interface PackedRasterHeader extends RasterGrid {
  columns: number;
  offsets: Uint32Array;
}

export function readRasterGrid(header: DataView, maxDimension: number, magic: number): RasterGrid {
  if (header.byteLength < PACKED_HEADER_BYTES || header.getUint32(0) !== magic) {
    throw new Error('Invalid packed raster header');
  }
  const width = header.getUint16(4, true);
  const height = header.getUint16(6, true);
  const originWest = header.getFloat64(8, true);
  const originNorth = header.getFloat64(16, true);
  const xStep = header.getFloat64(24, true);
  const yStep = header.getFloat64(32, true);
  const referenceCode = header.getUint32(44, true);
  if (width < 1 || width > maxDimension || height < 1 || height > maxDimension ||
      ![originWest, originNorth, xStep, yStep].every(Number.isFinite) || xStep <= 0 || yStep <= 0 ||
      referenceCode > 99_999_999) {
    throw new Error('Invalid packed raster grid');
  }

  return { width, height, originWest, originNorth, xStep, yStep, referenceCode };
}

export function readPackedHeader(header: DataView, size: number, maxDimension: number, magic = 0x47333041): PackedRasterHeader {
  const grid = readRasterGrid(header, maxDimension, magic);
  const columns = Math.ceil(grid.width / TILE_SIZE);
  const rows = Math.ceil(grid.height / TILE_SIZE);
  const indexLength = rows * columns + 1;
  const headerBytes = PACKED_HEADER_BYTES + indexLength * 4;
  if (header.getUint32(40, true) !== headerBytes || header.byteLength < headerBytes) {
    throw new Error('Invalid packed raster block index length');
  }
  const offsets = new Uint32Array(indexLength);
  for (let index = 0; index < offsets.length; index++) {
    const offset = header.getUint32(PACKED_HEADER_BYTES + index * 4, true);
    const previous = index === 0 ? headerBytes : offsets[index - 1];
    if (offset < previous || offset - previous > TILE_MAX_COMPRESSED_BYTES) {
      throw new Error('Invalid packed raster block range');
    }
    offsets[index] = offset;
  }
  if (offsets[0] !== headerBytes || offsets[offsets.length - 1] !== size) {
    throw new Error('Invalid packed raster object length');
  }
  return { ...grid, columns, offsets };
}
