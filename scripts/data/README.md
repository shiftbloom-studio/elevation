# Austria 1 m data import

Elevation uses the BEV ALS terrain model from Mapterhorn's `at1` source archive. The pinned source catalog points to the 15 September 2024 edition. The grid is EPSG:3035 and its orthometric height datum is EVRF2000 Austria (EPSG:9274). BEV generally specifies ±0.50 m vertical accuracy, with larger deviations possible in high alpine terrain. [BEV product specification](https://www.bev.gv.at/Services/Produkte/Digitales-Gelaendehoehenmodell/ALS-Hoehenraster.html) · [Mapterhorn source catalog](https://github.com/mapterhorn/mapterhorn/blob/8029a90d54e27bceee23ed6c703f7159c7fe6124/source-catalog/at1/file_list.txt)

Source credit is **BEV – Bundesamt für Eich- und Vermessungswesen, Digitales Geländehöhenmodell (ALS-DGM), CC BY 4.0, via Mapterhorn**. Mapterhorn converts BEV's GeoTIFFs to LERC with a maximum compression error of 0.001 m. Elevation repackages the normalized samples as gzip-compressed Float32 blocks with zero additional quantization. [Source license](https://github.com/mapterhorn/mapterhorn/blob/8029a90d54e27bceee23ed6c703f7159c7fe6124/source-catalog/at1/LICENSE.pdf) · [Mapterhorn normalization](https://github.com/mapterhorn/mapterhorn/blob/8029a90d54e27bceee23ed6c703f7159c7fe6124/pipelines/source_to_cog.py)

## Local sample

Install the requirements in a Python virtual environment. The importer was developed with Python 3.13.

```bash
python -m pip install --upgrade pip
python -m pip install -r scripts/data/requirements.txt
python scripts/data/import_at1.py sample
```

The sample reads only the needed byte ranges from the pinned Mapterhorn archive mirror and writes `.data/at1-vienna-sample-v1/`. It covers a small area around central Vienna, including Stephansplatz at `48.2082,16.3738`. Use the same release name in the worker when testing this data.

## National import

Allow disk space for the 109.5 GiB source archive and the derived blocks. The build processes bounded stripes and can resume in the same output directory after an interruption. Use the `--mirror` download option if the primary download server is unavailable.

```bash
python scripts/data/import_at1.py download
python scripts/data/import_at1.py national
```

The download resumes into `.data/source/at1.tar.part` and renames the complete file after verifying its size and Mapterhorn's published MD5. The builder checks the same digest, reads the GeoTIFFs inside the uncompressed TAR directly, and writes `.data/at1-2025-v1/`. [Mapterhorn attribution and archive checksums](https://download.mapterhorn.com/attribution.json)

Configure an rclone Cloudflare R2 remote named `elevation` with read/write credentials scoped to the private terrain bucket. Set `no_check_bucket = true` for the object-scoped token. Supply the original TAR when publishing a national release. [rclone R2 configuration](https://rclone.org/s3/#cloudflare-r2)

```bash
python scripts/data/import_at1.py publish .data/at1-2025-v1 --remote elevation:elevation-at --archive .data/source/at1.tar
```

The publisher stores the original archive at `sources/at1/5fb10eee3b3141d1432617222f2ca42c.tar`, verifies uploaded terrain blocks against local contents, then writes the manifest. Set `DATASET_RELEASE` to the published release. Publish changed terrain under a new release name so cached blocks remain consistent.

## Object format

- `<release>/manifest.json` records the release, scope, datum and rectangular bounds in tile coordinates. The base64 coverage bitset uses the least significant bit first, with index `(tileY - minTileY) * width + (tileX - minTileX)`.
- `<release>/tiles/<tileX>/<tileY>.f32.gz` contains exactly `256 × 256` little-endian Float32 elevations in metres after decompression. Cells are row-major from north to south and west to east. Store the object as gzip bytes without a `Content-Encoding` metadata field.
- Native BEV sample centres align with integer easting and northing. For projected coordinates `easting` and `northing`, compute `x = floor(easting + 0.5)` and `y = ceil(northing - 0.5)`. The tile indices are `floor(x / 256)` and `floor(y / 256)`. The local column is `x - tileX * 256` and the local row is `255 - (y - tileY * 256)`.
- Canonical Float32 `NaN` marks missing cells. The first valid sample in filename order owns duplicate boundary cells. Fully empty blocks are absent from both R2 and the coverage bitset.

## Global 30 m data import

`glo30-mapterhorn-v1` uses 24,675 degrees from Mapterhorn's `glo30.tar` and 1,800 Copernicus GLO-30 DGED 2023_1 degrees from OpenTopography for 85°S through the South Pole. The complete inventory contains 26,475 degrees. Heights use EGM2008 (EPSG:3855). The original 306,375,178,240-byte Mapterhorn TAR has MD5 `133453b85b63c4a04538d77956c314d3`. [Mapterhorn archive and mirror](https://source.coop/mapterhorn/mapterhorn/sources/glo30.tar) · [OpenTopography collection](https://doi.org/10.5069/G9028PQB)

Select `import-global` in **Deploy Elevation**. The self-hosted runner set in `IMPORT_RUNNER` streams the archive into `sources/glo30/133453b85b63c4a04538d77956c314d3.tar` in private R2, verifies the full archive checksum, and publishes a TIFF range index. The shard jobs read the normalized GeoTIFFs from that R2 archive and the supplemental GeoTIFFs from OpenTopography. They preserve the source grid and Float32 samples, including elevations of zero, and encode NoData as Float32 `NaN`. They verify uploaded object checksums and reuse completed degrees on retry. The workflow writes the manifest only after it finds every expected object in R2. Select `global` in **Deploy Elevation** to activate the verified release alongside Austria's national raster.

### Global object format

- `<release>/manifest.json` identifies the release, source snapshots, vertical datum and coverage. The base64 bitset has 360 columns and 180 rows, with index `(south + 90) * 360 + west + 180` and least-significant bit first.
- `<release>/degrees/<south>/<west>.g30` stores one degree in the source grid. Its little-endian header contains the `G30A` magic, `uint16` width and height, four `float64` values for the west and north pixel edges and positive cell spacing, a `uint32` total header length, and a reserved zero `uint32`.
- The header ends with one absolute `uint32` offset per row-major block and one final offset equal to the object size. Equal consecutive offsets mark an empty block. Each stored block is gzip-compressed, row-major, little-endian Float32 with 256 × 256 cells and `NaN` padding beyond the source grid. The Worker reads the index and needed block by byte range.

## USGS 3DEP 10 m data import

`usgs3dep13-mapterhorn-v1` contains 1,391 degrees from Mapterhorn's pinned 192,578,897,920-byte `usgs3dep13.tar` and 56 more Alaska degrees from the current USGS distribution. The archive has MD5 `9d267fa871a08ad6127adb51ee9cabc2`. The supplemental catalog pins object keys, sizes and ETags. The dated revision of `n47w093` takes precedence over the undated copy in the original archive. [Mapterhorn archive and mirror](https://source.coop/mapterhorn/mapterhorn/sources/usgs3dep13.tar) · [USGS source and public-domain terms](https://data.usgs.gov/datacatalog/data/USGS%3A3a81321b-c153-416f-98b7-cc8e5f0e17c3)

Run **Deploy Elevation** with `import-us` to verify the archive, build the degrees and publish the manifest in R2. Run it with `us` to activate the verified release alongside Austria and GLO-30. `archive-us` transfers and verifies the original archive on its own. Jobs resume from previously verified R2 objects.

The importer trims the overlapping six-pixel margins to each degree's native 10,800 × 10,800 core and preserves Float32 heights. Lookup treats WGS 84 input as NAD83 on this nominal 10 m grid. The object format matches GLO-30 with one addition. At byte offset 44, the `uint32` holds vertical EPSG code `5703` for the contiguous USA and zero when the vertical reference is unspecified. The Worker uses the source affine transform and reads values by byte range.

## German DGM data import

`de-mapterhorn-v1` uses the 16 German 1 m terrain archives from Mapterhorn and its 25 cm Baden-Württemberg terrain archive. The pinned source catalogue records archive sizes, published checksums, attribution, and the original horizontal and vertical references. The archives contain 376,794 GeoTIFFs. [Mapterhorn source catalogue](https://mapterhorn.com/attribution/)

Run **Deploy Elevation** with `import-de` to transfer the original archives to private R2, verify their checksums, and publish the packed rasters and geographic search index. Use `archive-de` for the original archive transfer alone. Select `de` after publication to activate the German release with the active overlays. Shard retries reuse previously validated objects.

The importer preserves the native UTM grid and Float32 source heights. It uses each GeoTIFF's NoData mask. The Worker tries 25 cm cells in Baden-Württemberg, then valid 1 m cells, and uses the coarser active raster when regional coverage runs out.

- `<release>/manifest.json` records state sources and search coverage. The index has 110 longitude columns starting at 5°E and 90 latitude rows starting at 47°N, both at 0.1° intervals. Each LSB-first coverage bit corresponds to `row * 110 + column`.
- `<release>/index/<row>/<column>.json` lists intersecting GeoTIFFs with their geographic envelopes and native dimensions. The Worker projects the location into each candidate's native CRS and checks the actual affine bounds.
- `<release>/rasters/<state-source>/<tar-ordinal>.g30` stores the native tiles using the same fixed header and block offset table as GLO-30. The magic is `G30D` and the final fixed header value is the horizontal EPSG code. Each gzip block holds four byte planes of 65,536 bytes in little-endian Float32 byte order. This encoding preserves the Float32 bits and reduces storage.

## Iceland ÍslandsDEM data import

`is-mapterhorn-v1` uses Mapterhorn's 1,701,160,960-byte `is.tar` archive with MD5 `4d80c7f53fc39d9a4a40a192297604f3`. It contains the 52,000 × 37,000 pixel ÍslandsDEM v1.0 GeoTIFF at 10 m. Its native grid uses EPSG:8088 and elevations use EPSG:8089. [Mapterhorn archive](https://source.coop/mapterhorn/mapterhorn/sources/is.tar) · [ÍslandsDEM source catalogue](https://gatt.natt.is/geonetwork/srv/api/records/e6712430-a63c-4ae5-9158-c89d16da6361)

Run **Deploy Elevation** with `import-is` to verify the original archive in R2, then pack the original grid and valid cells into `is-mapterhorn-v1/rasters/is/0.g30` using the German block format. The manifest contains the single raster envelope and its 0.1° lookup bitmap. Its grid starts at 27°W and 62°N, with 150 longitude columns and 60 latitude rows. Select `is` to activate the verified release alongside GLO-30 and the other active overlays. `archive-is` transfers and verifies the original archive on its own.

## Additional Mapterhorn regional releases

The pinned [regional source catalogue](regional-sources.json) records the source's archive checksum, byte length, TIFF count and licence. A source on hold requires its source-specific issue to be resolved before import. Select archives that provide a finer native grid or valid cells in gaps left by all finer active sources. Review original acquisition and processing details before adding a resampled product.

Run **Deploy Elevation** with `import-regional` and a comma-separated `regional_batch`. Set `regional_sources` to the cumulative list of sources to publish, including earlier completed sources. On retry, the regional archive job reuses the same R2 multipart upload. It checks existing parts against the pinned source, resumes the full archive hash and TAR index from verified checkpoints, and uploads missing parts. It publishes the TIFF index after validating the complete archive. The importer retains native grids and normalizes measured heights to metres. Oversized TIFFs are split at native pixel boundaries. It writes the source manifest only after it finds every packed object in R2. The regional manifest combines the verified source indexes into 1° degree bins and 0.1° children in dense areas.

Select `regional` and the verified `regional_release` to activate it alongside GLO-30 and the existing overlays. Use a fresh release name when changing the list of sources or their lookup metadata. Publication retains the native archive format for included sources in the checked-in release plan. For additional verified native indexes, set `regional_native_sources` to those source IDs. The `archive-regional` operation transfers originals independently. Use `prepare-regional` to transfer, pack and index independent batches, then `publish-regional` to assemble a cumulative release from the completed indexes.
