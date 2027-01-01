# Elevation by shiftbloom studio.

An MIT-licensed elevation API and interactive map explorer. Query a latitude and longitude for an elevation in metres. The API prefers the finest available raster at each point. The regional terrain models include 1 m data for Austria and Germany, 25 cm data for Baden-Württemberg, and 10 m data from USGS 3DEP and ÍslandsDEM. The nominal 30 m Copernicus GLO-30 surface model fills gaps in regional coverage.

**Production target** · [elevation.shiftbloom.studio/api](https://elevation.shiftbloom.studio/api)

**API contract** · [API, load testing and costs](docs/api.md)

```sh
curl "https://elevation.shiftbloom.studio/api/elevation?lat=48.2082&lon=16.3738"
```

```sh
curl "https://elevation.shiftbloom.studio/api/elevation" \
  -H "Content-Type: application/json" \
  -d '{"locations":[{"latitude":48.2082,"longitude":16.3738},{"latitude":47.2692,"longitude":11.4041}]}'
```

A batch accepts up to 32 locations and returns results in input order. Each result identifies its raster and vertical datum. A gap in coverage, such as a point in the open ocean, returns `NO_DATA` for that location. An unavailable release returns `503`.

The map also measures routes. Draw a line or open a GPX file to get its height profile with climb, descent and a CSV of the sampled points. The GPX file is read in the browser. At most 256 points along the route go to the batch API, which leaves room within the public rate limit. The profile stops where the height system changes or terrain data is missing, and climb and descent skip these places. Sources that name no height reference are each treated as a system of their own.

A third tool checks whether two points can see each other over the ground, from heights you enter for each end. It reads up to 256 points along the great circle and lowers the sight line by `a × b × (1 − k) ÷ (2 × R)`, where `a` and `b` are the distances to the two ends, `R` is 6,371 km and `k = 0.13` is the usual refraction coefficient for average air. It gives no answer over a data gap or a change of height system. Bare-ground models leave out trees and buildings, and a ridge narrower than the point spacing can be missed.

A fourth tool answers when the sun reaches a place on a given day. The browser works out where the sun stands and reads up to 1,024 heights in steps of 256 and then 128, first spread over the day and then on the ridges that could hide the sun. That can be more than the rate limit allows in 10 seconds, and the tool then waits for a moment. The times are for the upper edge of the sun, 1.7 m above bare ground, in average air. Trees and buildings are not part of it. There is no answer while the sun stands over a stretch without terrain data.

How well this holds: the sun's position is within 0.01° of [JPL Horizons](https://ssd.jpl.nasa.gov/horizons/) for 100 moments between the equator and Tromsø. For 240 random pairs of a place and a day around Elm in Switzerland, against every few metres of the 2 m swissALTI3D grid, 96 % of the first and last times were within 5 minutes and 2 % were off by more than 10. Viganella in Italy, whose sun is known to return on 2 February, gets its first sun on that day. Where the sun skims along a ridge, a few metres of ground can move a time much further.

"Copy link" in the route, sight line and sun tools puts the points into the address behind the `#`, for example `/#sun=46.918586,9.172021&day=2027-03-13`. Browsers do not send that part to the server, though opening the link looks up the heights of those places. A link is only made on a click and never from a GPX file.

## Run the Vienna sample

Use Node.js 26 (CI runs 26; `engines` requires 22.12 or newer) and a Python environment that supports the pinned NumPy and Rasterio wheels. The sample reads only the needed byte ranges from Mapterhorn’s original archive and seeds the local Workers R2 emulator. It covers central Vienna on the same grid as the national release.

```sh
npm ci
python -m pip install -r scripts/data/requirements.txt
python scripts/data/import_at1.py sample
npm run seed:local -- .data/at1-vienna-sample-v1
npm run dev -- --var DATASET_RELEASE:at1-vienna-sample-v1
```

Open [the local explorer](http://localhost:8787/) or call [the local Vienna lookup](http://localhost:8787/api/elevation?lat=48.2082&lon=16.3738).

```sh
npm run check
npm test
npm audit --audit-level=moderate
```

## Publish Austria to Cloudflare

Use a Workers Paid account with an active `shiftbloom.studio` zone. The Worker `elevation`, the private R2 bucket `elevation-at` and the custom domain `elevation.shiftbloom.studio` are provisioned in the account. Configure an `rclone` S3 remote named `elevation` with an R2 API token scoped to that bucket. The read-only lookup path uses an R2 binding, with no public bucket URL or S3 credentials in the Worker.

Run the **Deploy Elevation** GitHub Actions workflow on `main` to deploy with the repository's scoped credentials. The `import-*`, `archive-*` and `prepare-regional` operations need a self-hosted runner: set the repository variable `IMPORT_RUNNER` to its label, otherwise they stop before the first transfer. The runner must keep its default `self-hosted` label. This repository is public, and a pull request from a fork can name any runner label. Require approval for all fork workflows in the Actions settings and keep the runner connected only while an import runs. On GitHub Enterprise Cloud, a runner group limited to `deploy.yml` on `main` closes the gap completely. Use `import-global` to transfer the Mapterhorn archive, add the missing 30 m south-polar tiles, and publish the verified R2 manifest. Then use `global` to activate it alongside the Austria-wide release. `national` preserves an active global release. `sample` is for the initial Vienna-only bootstrap or an active sample deployment. The workflow exercises the Worker against the private R2 data before deployment and verifies the active Cloudflare version afterward. [Import and release details](scripts/data/README.md#global-30-m-data-import)

Use `import-us` to publish the USGS 3DEP release to R2, then use `us` to activate it alongside Austria and the global raster. The `national` and `global` deployment modes preserve an active USGS release. [USGS import and release details](scripts/data/README.md#usgs-3dep-10-m-data-import)

Use `import-de` to publish Mapterhorn's German state terrain models in R2, then use `de` to activate them with the current datasets. [German import and release details](scripts/data/README.md#german-dgm-data-import)

Use `import-is` to publish the Iceland ÍslandsDEM release, then `is` to activate it. [Iceland import and release details](scripts/data/README.md#iceland-íslandsdem-data-import)

Use `import-regional` (or `prepare-regional` and `publish-regional` for independent batches) with `regional_batch`, `regional_sources` and `regional_release` to publish additional Mapterhorn regional sources, then `regional` to activate the verified release. The `archive-*` operations transfer and verify the original archives on their own. [Regional release details](scripts/data/README.md#additional-mapterhorn-regional-releases)

Wrangler authenticates with an account API token scoped to the `elevation` Worker, since `wrangler login` does not support Worker-scoped permissions. Keep both values out of the repository. The custom domain is managed in the Cloudflare dashboard, so `wrangler.jsonc` has no `routes` and a deploy leaves the domain unchanged.

```sh
python scripts/data/import_at1.py download
python scripts/data/import_at1.py national
python scripts/data/import_at1.py publish .data/at1-2025-v1 --archive .data/source/at1.tar --remote elevation:elevation-at
```

The archive alone is 109.5 GiB. Keep space for the derived blocks as well. The publisher preserves the original archive, verifies the derived objects and writes the manifest last. Use a fresh release ID for any change to the source, layout or encoding, and update `DATASET_RELEASE` in `wrangler.jsonc` as part of the rollout. Activate the new release only after its manifest is present and retain the prior prefix for rollback. [Importer and object format](scripts/data/README.md)

## Data and architecture

The Austria source is Mapterhorn's `at1` GeoTIFF archive, which contains its normalized copy of the BEV release of 15 September 2024. The API looks up the nearest cell on the native EPSG:3035 grid, preserves the source heights in EPSG:9274 and reports them in metres rounded to two decimal places. The WGS 84 input is treated as ETRS89 for this lookup. BEV gives ±0.50 m as the typical height accuracy and notes that errors can be higher in alpine terrain. [Mapterhorn source catalog](https://github.com/mapterhorn/mapterhorn/blob/8029a90d54e27bceee23ed6c703f7159c7fe6124/source-catalog/at1/file_list.txt) · [BEV product specification](https://www.bev.gv.at/Services/Produkte/Digitales-Gelaendehoehenmodell/ALS-Hoehenraster.html)

The global release combines Mapterhorn's original GLO-30 archive with OpenTopography's Copernicus GLO-30 DGED 2023_1 cells south of 85°S. The Worker samples the native WGS 84 grid at 1 arcsecond north to south, with longitude spacing that varies by latitude. The elevations are measured relative to EGM2008 (EPSG:3855) and can include buildings and vegetation. [Mapterhorn attribution](https://mapterhorn.com/attribution/) · [OpenTopography collection](https://doi.org/10.5069/G9028PQB)

The USGS 3DEP release combines Mapterhorn's archived 1/3-arcsecond bare-earth grid with 56 directly sourced USGS degrees in Alaska. Results use NAVD88 (EPSG:5703) in the contiguous USA. `source-defined` identifies 3DEP values outside that region whose vertical reference is absent from the source GeoTIFF. [USGS 3DEP catalogue](https://data.usgs.gov/datacatalog/data/USGS%3A3a81321b-c153-416f-98b7-cc8e5f0e17c3) · [USGS coordinate and height references](https://www.usgs.gov/faqs/what-projection-horizontal-datum-vertical-datum-and-resolution-a-usgs-digital-elevation-model)

The German release uses Mapterhorn's original terrain archives from all 16 states, including the 25 cm terrain model for Baden-Württemberg. Each result identifies the state source and its vertical datum. Source heights and native UTM grids are preserved. [Mapterhorn source catalogue](https://mapterhorn.com/attribution/)

The Iceland release uses Mapterhorn's 10 m ÍslandsDEM v1.0 with the native ISN2016 Lambert grid (EPSG:8088) and the ISH2004 height reference (EPSG:8089). The Worker uses GLO-30 for points beyond the Iceland raster or in its NoData areas. [ÍslandsDEM source catalogue](https://gatt.natt.is/geonetwork/srv/api/records/e6712430-a63c-4ae5-9158-c89d16da6361)

The lookup core depends on a small storage interface. The Worker reads immutable, versioned Float32 blocks from private R2, uses a bounded isolate cache and a per-location Cloudflare cache, and groups batch points that share a block. It caps concurrent block reads in each request. The browser uses MapLibre GL with OpenFreeMap and makes API calls directly to the Worker. Cloudflare's static assets runtime delivers the application files. The core and file format can be reused by a future self-hosted server or npm package.

## Credits

Terrain © Bundesamt für Eich- und Vermessungswesen (BEV), via Mapterhorn, CC BY 4.0. Elevation repackages the raster into lookup blocks. [Mapterhorn source attribution](https://mapterhorn.com/attribution/) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)

Global source and licence credits are listed in the [data notices](public/third-party-notices.txt).

Basemap from OpenFreeMap, using OpenMapTiles and data © OpenStreetMap contributors. [OpenFreeMap](https://openfreemap.org/) · [OpenStreetMap copyright](https://www.openstreetmap.org/copyright)
