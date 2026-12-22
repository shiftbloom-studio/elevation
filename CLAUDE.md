# CLAUDE.md

## What this is

Elevation by shiftbloom studio: a public, MIT-licensed elevation API (lat/lon to metres, batches of up to 32) and a MapLibre map explorer, served by one Cloudflare Worker. Terrain lives as immutable, versioned Float32 blocks in a private R2 bucket. The finest valid raster wins (DE 25 cm/1 m, AT 1 m, US/IS 10 m, GLO-30 30 m fallback). API contract: `docs/api.md`. Data importer docs: `scripts/data/README.md`.

## Stack

TypeScript (run natively by Node via `--experimental-strip-types`, so erasable syntax only), Vite 8 (web build into `dist/`), Cloudflare Workers + static assets + R2 + rate limiting binding, MapLibre GL, LERC/proj4. Python 3.13 importers in `scripts/data/` (NumPy, Rasterio). Node 26 (CI); `engines` is >=22.12.

## Layout

- `src/core/` runtime-neutral lookup core: `terrain.ts` (catalog and datasets), `packed-*.ts`/`projected-terrain.ts` (block formats), `native-raster.ts` + `ostn15.ts` (native grids), `bytes.ts`.
- `src/worker/` Worker: `index.ts` (env, release wiring, isolate cache), `api.ts` (routes), `storage.ts` (R2), `native-lerc.ts`.
- `src/web/` browser app (`main.ts`, `map.ts`, `elevation-cache.ts`, `style.css`; `route.ts` route sampling, climb and CSV; `sight.ts` sight line with curvature and refraction; `sun.ts` sun position and the search for the skyline; `profile.ts`, `sight-view.ts` and `sun-view.ts` the three tools; `chart.ts` shared height chart; `link.ts` links to share, behind the `#`; `heights.ts` batch lookups); `index.html`, `public/` static files.
- `scripts/` Node tools (seed, load test, deploy verification, R2 smoke read) and `scripts/data/` Python importers and release publishers.
- `test/` Node `node:test` files (`*.test.mjs`) and Python tests (`test_*.py`) for the importers.
- `wrangler.jsonc` Worker config; `.github/workflows/ci.yml` and `deploy.yml`.

## Commands

```sh
npm ci
npm run check        # tsc for worker and web
npm test             # node --test over test/
npm run build        # vite build
npm run dev          # build + wrangler dev (http://localhost:8787)
npm run seed:local -- .data/at1-vienna-sample-v1   # after: python scripts/data/import_at1.py sample
npm run load:local   # local benchmark; npm run load for load tests
```

CI runs `npm audit --audit-level=moderate`, `check`, `test`, `vite build` and a `wrangler deploy --dry-run`.

## Deploy

Run the **Deploy Elevation** workflow (workflow_dispatch) on `main`. The `dataset` input selects a deployment (`national`, `sample`, `global`, `us`, `de`, `is`, `regional`) or an import (`import-*`, `archive-*`, `prepare-regional`, `publish-regional`). Releases are activated through the `*_DATASET_RELEASE` vars in `wrangler.jsonc`; the workflow verifies R2 data before and the active version after deploy. `npm run deploy` exists but is not the normal path. The custom domain is managed in the Cloudflare dashboard (no `routes` in the config).

## Conventions

- Conventional Commits, squash merge, English, Node 26.
- Never change published terrain in place: use a fresh release ID and keep the previous prefix for rollback.
- Source heights and native grids are preserved; every result reports its raster and vertical datum.
- Keep credits in `public/third-party-notices.txt` and README current when adding a data source.

## Gotchas

- `wrangler.jsonc` is the source of truth for active release names; `previews` has its own release vars and rate-limit namespace.
- `deploy` and `dev` run `scripts/prepare-workers-build.mjs` through the Wrangler `build` hook.
- The Worker reads R2 only through the binding; no public bucket URL, no S3 credentials in the Worker.
- Importers need very large disk space (the Austria archive alone is 109.5 GiB) and an `rclone` R2 remote named `elevation`; never commit `.data/`, `.env*` or tokens.
- `NO_DATA` is a valid per-location result; an unavailable release returns 503.
