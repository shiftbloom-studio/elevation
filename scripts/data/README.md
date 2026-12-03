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
python scripts/data/import_at1.py publish .data/at1-2025-v1 --remote elevation:shiftbloom-elevation-at1 --archive .data/source/at1.tar
```

The publisher stores the original archive at `sources/at1/5fb10eee3b3141d1432617222f2ca42c.tar`, verifies uploaded terrain blocks against local contents, then writes the manifest. Set `DATASET_RELEASE` to the published release. Publish changed terrain under a new release name so cached blocks remain consistent.

## Object format

- `<release>/manifest.json` records the release, scope, datum and rectangular bounds in tile coordinates. The base64 coverage bitset uses the least significant bit first, with index `(tileY - minTileY) * width + (tileX - minTileX)`.
- `<release>/tiles/<tileX>/<tileY>.f32.gz` contains exactly `256 × 256` little-endian Float32 elevations in metres after decompression. Cells are row-major from north to south and west to east. Store the object as gzip bytes without a `Content-Encoding` metadata field.
- Native BEV sample centres align with integer easting and northing. For projected coordinates `easting` and `northing`, compute `x = floor(easting + 0.5)` and `y = ceil(northing - 0.5)`. The tile indices are `floor(x / 256)` and `floor(y / 256)`. The local column is `x - tileX * 256` and the local row is `255 - (y - tileY * 256)`.
- Canonical Float32 `NaN` marks missing cells. The first valid sample in filename order owns duplicate boundary cells. Fully empty blocks are absent from both R2 and the coverage bitset.
