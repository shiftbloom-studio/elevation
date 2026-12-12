# Elevation API

The public API is configured for `https://elevation.shiftbloom.studio/api`. The examples use the local Worker on port 8787. The API accepts WGS 84 latitude and longitude in decimal degrees. It is public, serves JSON and supports cross-origin requests.

## Active datasets

```sh
curl http://127.0.0.1:8787/api
```

`datasets` lists the active rasters in order of increasing cell size. Each entry identifies its release, source, producer, vertical datum and scope. The existing `dataset` field identifies the Austria release when it is active. The scopes are `sample`, `regional`, `national` and `global`. `limits.maxLocations` is the maximum number of points in one batch.

The API selects the first valid cell in resolution order. The available rasters are Germany's 25 cm (`de-dgm025`) and 1 m (`de-dgm1`) state models, Austria's 1 m BEV model (`at1`), the 10 m USGS 3DEP (`usgs3dep13`) and ÍslandsDEM (`is-dem`) models, and the nominal 30 m Copernicus surface model (`glo30`). A point with no valid cell in any active raster returns `NO_DATA`. The GLO-30 surface model can include trees and buildings. [Mapterhorn source catalogue](https://mapterhorn.com/attribution/) · [USGS 3DEP catalogue](https://data.usgs.gov/datacatalog/data/USGS%3A3a81321b-c153-416f-98b7-cc8e5f0e17c3) · [Copernicus product description](https://dataspace.copernicus.eu/explore-data/data-collections/copernicus-contributing-missions/collections-description/COP-DEM)

Each height retains its source reference. The API reports EVRF2000 Austria (EPSG:9274), NAVD88 (EPSG:5703) for the contiguous USA, or EGM2008 (EPSG:3855) for GLO-30. The USGS dataset metadata uses `source-defined` because the height reference varies across its coverage. Outside the contiguous USA, results also use `source-defined` when the source GeoTIFF gives no vertical reference. [USGS coordinate and height references](https://www.usgs.gov/faqs/what-projection-horizontal-datum-vertical-datum-and-resolution-a-usgs-digital-elevation-model)

German results report the state reference. Most sources use DHHN2016 (EPSG:7837). The Schleswig-Holstein archive uses DHHN92 (EPSG:5783). The German entries in `datasets` include a `sources` list with attribution and the source-specific datum. [German DGM1 documentation](https://sg.geodatenzentrum.de/web_public/gdz/dokumentation/deu/dgm1.pdf#page=4)

ÍslandsDEM values use the native ISN2016 Lambert grid (EPSG:8088) and ISH2004 height reference (EPSG:8089). Cells outside its coverage or masked as NoData use the global model when it has a valid cell. [ÍslandsDEM source catalogue](https://gatt.natt.is/geonetwork/srv/api/records/e6712430-a63c-4ae5-9158-c89d16da6361)

Additional Mapterhorn regional releases group their sources by cell size. For example, `mapterhorn-0-5m` identifies 0.5 m cells. The metadata `sources` lists the native dataset names, regions, producers and attribution for that resolution. The API returns the archive's ID in `sourceId` and the native projection in `horizontalCrs`. When several resolutions cover a point, the API tries the finest valid cell first.

The Greenland surface model (`dkgreenland`) reports a 2 m output grid. Its source resolution varies across the ArcticDEM, GIMP and TREx inputs. The producer uses resampled TREx values where the models disagree and reports errors on some steep peaks. [Greenland surface elevation model](https://dataforsyningen.dk/data/hjdemodel-grnland)

## Single location

```sh
curl 'http://127.0.0.1:8787/api/elevation?lat=48.208174&lon=16.373819'
```

Use exactly one `lat` and one `lon` parameter. `lng` and `long` are accepted in place of `lon`. Latitude ranges from −90 to 90 and longitude from −180 to 180, inclusive.

| Field | Type | Meaning |
| --- | --- | --- |
| `latitude` | number | Requested latitude |
| `longitude` | number | Requested longitude |
| `elevation` | number | Sampled elevation in the source height reference |
| `unit` | string | `m` |
| `resolution` | number | Nominal raster cell size in metres |
| `dataset` | string | Active dataset ID from `GET /api` |
| `release` | string | Version of the dataset used for the lookup |
| `verticalDatum` | string | Source height reference |
| `sourceId` | string | Mapterhorn archive source ID for regional, German and ÍslandsDEM results |
| `horizontalCrs` | string | Native horizontal raster CRS when available |

## Multiple locations

```sh
curl 'http://127.0.0.1:8787/api/elevation' \
  -H 'Content-Type: application/json' \
  -d '{"locations":[{"latitude":48.208174,"longitude":16.373819},{"latitude":48.209173,"longitude":16.373572}]}'
```

Send 1–32 locations and at most 8,192 bytes of uncompressed UTF-8 JSON. `latitude` and `longitude` must be numbers. The API rejects unrecognized query parameters and JSON fields.

The response contains a `results` array with one result per input position, including repeated positions, in input order. Each covered position has the same fields as a single-location response. When a position has no terrain data, its result contains the input `latitude`, `longitude` and an `error` with `code: "NO_DATA"`. Other covered positions still return their elevations. Invalid requests and unavailable dataset storage return an error for the whole request.

## Client caching

Successful single-location GET responses can be reused in a private cache for 60 seconds. Metadata from `GET /api` can be stored and revalidated before reuse. Both responses provide an `ETag` and an `X-Elevation-Generation` header. The generation changes when the serving Worker version or an active raster release changes.

Send a stored `ETag` as `If-None-Match` to revalidate. The API returns `304 Not Modified` with no body when the response is current. The generation and cache headers are also present on the 304. Batch POST responses and errors, including `NO_DATA`, use `Cache-Control: no-store`.

## Errors

The API returns errors as `{"error":{"code":"…","message":"…"}}`. Branch on `code` when handling errors programmatically.

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `INVALID_COORDINATES` | Missing or invalid coordinates |
| 400 | `INVALID_REQUEST` | Invalid request structure or parameters, including duplicate coordinate parameters |
| 404 | `NO_DATA` | No valid terrain cell at the requested point |
| 404 | `NOT_FOUND` | Unknown API path |
| 405 | `METHOD_NOT_ALLOWED` | Method is unavailable on this path |
| 413 | `PAYLOAD_TOO_LARGE` | Request body exceeds the allowed size |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | Batch requires uncompressed `application/json` |
| 429 | `RATE_LIMITED` | Request or coordinate allowance exceeded |
| 503 | `DATA_UNAVAILABLE` | Active data could not be opened or read |

Responses with `429` or `503` include `Retry-After` in seconds.

## Measuring throughput

After building the [Vienna sample](../README.md#run-the-vienna-sample), run the local workerd harness at 100 requests per second. It loads a separate in-memory R2 instance from the prepared files and probes the centres of all 81 terrain blocks. The harness raises the rate allowance for a single loopback client. Use `--warm` to read each block before measurement.

```sh
npm run load:local -- --seconds 30
npm run load:local -- --seconds 30 --warm
```

Run a short smoke test against the local Worker with its normal rate limits.

```sh
node scripts/load.mjs --mode mixed --rate 10 --seconds 10
```

The public limit uses 600 units per 10 seconds for each IPv4 address or IPv6 `/64` prefix in a Cloudflare location. Each lookup consumes two units plus one per coordinate. Metadata and malformed lookup requests consume three units. Cloudflare’s counters are approximate and local to each Cloudflare location. [Cloudflare rate limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)

Use a separate local or staging Worker for 100 requests per second from one load generator. Set `API_RATE` above 3,000 units per 10 seconds for single lookups or above 34,000 for batches of 32.

```sh
node scripts/load.mjs --mode single --rate 100 --seconds 60
node scripts/load.mjs --mode batch --rate 100 --batch-size 8 --seconds 60
node scripts/load.mjs --mode mixed --rate 100 --seconds 60
```

The script schedules traffic independently of response completion and checks that every success contains the requested coordinates and an elevation. It reports client-side p50, p95 and p99 for each method, observed start rate, scheduling delay, status errors and dropped arrivals. In `mixed` mode it alternates GET and POST at the requested total rate. The default targets are p95 ≤ 150 ms, p99 ≤ 300 ms, ≤ 0.1% failed requests and zero dropped arrivals per method. Failed targets give a nonzero exit code. These are benchmark thresholds for a chosen deployment and traffic mix. [Why an arrival-rate test uses an open model](https://grafana.com/docs/k6/latest/using-k6/scenarios/concepts/open-vs-closed/)

The default workload repeats covered points in central Vienna. To measure a wider working set, pass `--points coordinates.json` with an array of covered `{"latitude":48.208174,"longitude":16.373819}` objects. Test points across different raster blocks for the cold-data path and repeated points for the warm path. Use `--batch-size 32` to exercise the largest batch.

Use `--url https://<staging-host>` for a deployed test with R2. Give the load generators enough staging rate-limit allowance for both request count and batch weight. Run from representative client regions and compare results with Worker CPU time, wall time and error metrics. Local runs exercise workerd and local R2 storage. A deployed test measures the network and regional cache characteristics of the service. [Cloudflare local development](https://developers.cloudflare.com/workers/local-development/) · [Worker metrics](https://developers.cloudflare.com/workers/observability/metrics-and-analytics/) · [Cache locality](https://developers.cloudflare.com/workers/runtime-apis/cache/)

### Vienna prototype measurements

The local workerd harness completed 3,000 requests in each 30-second run at 100 requests per second, split evenly between single lookups and batches of eight. Each run covered 81 real Mapterhorn blocks with zero failed or dropped requests.

| Cache at start | Single p95 / p99 | Batch p95 / p99 | Local latency targets |
| --- | ---: | ---: | --- |
| Prewarmed | 19 / 37 ms | 23 / 42 ms | Passed |
| Cold | 1,261 / 2,180 ms | 1,276 / 2,156 ms | Missed |

The cold run includes filling the local cache from the R2 emulator. The performance release gate is a staging run with the national dataset, real R2 and a representative mix of cached and uncached points.

## Cloudflare capacity and request costs

At a continuous 100 API requests per second, the Worker receives 259.2 million requests over 30 days. The Workers Free daily allowance of 100,000 requests would last about 17 minutes at this rate. Workers Paid Standard lists $79.76 for the subscription and request volume in this scenario, plus CPU usage. This assumes the account’s monthly included usage is available. [Workers limits](https://developers.cloudflare.com/workers/platform/limits/#daily-requests) · [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)

R2 Class B reads depend on the number of distinct raster blocks in each request and whether those blocks are already cached. A cold GLO-30 degree also needs a range read for its block index. The table estimates Standard read charges over 30 days, assuming 10 million monthly Class B reads are included and rounding up to the nearest billable million. Manifest reads, imports and storage are charged separately. [R2 pricing](https://developers.cloudflare.com/r2/pricing/)

| Average raster reads per API request | R2 reads per month | R2 Class B charges |
| ---: | ---: | ---: |
| 0.1 | 25.92 million | $5.76 |
| 1 | 259.2 million | $90.00 |
| 8 | 2,073.6 million | $743.04 |
| 32 | 8,294.4 million | $2,982.60 |
