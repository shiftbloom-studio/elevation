import "@fontsource-variable/bricolage-grotesque";
import "@fontsource-variable/jetbrains-mono";
import "./style.css";
import { elevationGeneration, getSavedElevation, isElevation, saveElevation } from "./elevation-cache";
import type { Elevation } from "./elevation-cache";
import { isLink, readLink } from "./link";
import type { Point, createMap } from "./map";
import { initializeProfile } from "./profile";
import { initializeSight } from "./sight-view";
import { initializeSun } from "./sun-view";

type Dataset = {
  id: string;
  scope: "sample" | "national" | "regional" | "global";
  resolution: number;
  sources?: { id: string; name?: string; producer: string }[];
};
type LookupPayload = Partial<Elevation> & { error?: { code?: string } };
type DatasetMetadata = { generation: string | null; expiresAt: number };

function element<T extends HTMLElement>(id: string) {
  const target = document.getElementById(id);
  if (!target) throw new Error(`Missing element ${id}`);
  return target as T;
}

const form = element<HTMLFormElement>("coordinate-form");
const latitudeInput = element<HTMLInputElement>("latitude");
const longitudeInput = element<HTMLInputElement>("longitude");
const result = element("result");
const elevationValue = element("elevation-value");
const elevationUnit = element("elevation-unit");
const resultDetail = element("result-detail");
const coverage = element("coverage-status");
const mapStatus = element("map-status");
const mapArea = element("map-area");
const numberFormat = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 2 });

let map: ReturnType<typeof createMap> | undefined;
let selected: Point = { latitude: latitudeInput.valueAsNumber, longitude: longitudeInput.valueAsNumber };
let request: AbortController | undefined;
let requestSequence = 0;
let austrianDataset: Dataset | undefined;
let germanyDataset: Dataset | undefined;
let germanyQuarterMetre: Dataset | undefined;
let usDataset: Dataset | undefined;
let icelandDataset: Dataset | undefined;
let globalDataset: Dataset | undefined;
let regionalSources = new Map<string, string>();
let userHasSelected = false;
let linkBroken = false;
let datasetMetadata: DatasetMetadata | undefined;
let metadataRequest: Promise<DatasetMetadata> | undefined;

function mapMessage(message: string) {
  mapStatus.textContent = message;
  mapStatus.hidden = message === "";
}

function showResult(state: "loading" | "error" | "success", message: string, value?: number) {
  result.dataset.state = state;
  elevationValue.textContent = value === undefined ? "—" : numberFormat.format(value);
  elevationUnit.hidden = value === undefined;
  resultDetail.textContent = message;
  map?.setReading(value === undefined ? "" : `${numberFormat.format(value)} m`);

  if (state === "loading") {
    elevationValue.parentElement?.classList.remove("reveal");
  } else if (state === "success") {
    elevationValue.parentElement?.classList.add("reveal");
  }
}

function unavailableMessage(code: string | undefined) {
  switch (code) {
    case "NO_DATA":
      return austrianDataset?.scope === "sample" && !globalDataset && !usDataset && !germanyDataset && !germanyQuarterMetre && !icelandDataset && !regionalSources.size
        ? "No terrain data at this point in the Vienna sample. Try 48.2082, 16.3738."
        : "No terrain data is available for this point.";
    case "DATA_UNAVAILABLE":
      return "The elevation dataset is currently unavailable.";
    case "RATE_LIMITED":
      return "Too many requests. Wait a moment and try again.";
    default:
      return "Could not look up this point. Try again in a moment.";
  }
}

function datumName(code: string) {
  return code === "EPSG:9274" ? "EVRF2000 Austria"
    : code === "EPSG:5703" ? "NAVD88"
    : code === "EPSG:7837" ? "DHHN2016"
    : code === "EPSG:5783" ? "DHHN92"
    : code === "EPSG:8089" ? "ISH2004"
    : code === "EPSG:3855" ? "EGM2008" : code;
}

function sourceName({ dataset, sourceId }: Pick<Partial<Elevation>, "dataset" | "sourceId">) {
  return dataset === "usgs3dep13" ? "USGS terrain grid"
    : dataset === "is-dem" ? "Icelandic terrain grid"
    : dataset === "de-dgm1" || dataset === "de-dgm025" ? "German terrain grid"
    : typeof dataset === "string" && dataset.startsWith("mapterhorn-")
      ? regionalSources.get(sourceId ?? "") ?? "Mapterhorn terrain grid"
    : dataset === "glo30" ? "Copernicus surface grid" : "terrain grid";
}

async function lookup(point: Point, revealOnMap: boolean) {
  request?.abort();
  const sequence = ++requestSequence;
  const controller = new AbortController();
  request = controller;
  selected = point;
  map?.setPoint(point, revealOnMap);
  showResult("loading", "Looking up the selected point…");

  const timeout = window.setTimeout(() => controller.abort(), 8_000);
  const query = new URLSearchParams({ lat: String(point.latitude), lon: String(point.longitude) }).toString();
  try {
    const saved = getSavedElevation(query);
    let payload: LookupPayload | undefined;
    let response: Response | undefined;
    if (saved) {
      const metadata = await loadDatasetMetadata().catch(() => undefined);
      controller.signal.throwIfAborted();
      if (metadata?.generation === saved.generation) payload = saved.value;
    }

    if (!payload) {
      response = await fetch(`/api/elevation?${query}`, { cache: "no-cache", signal: controller.signal });
      payload = await response.json() as LookupPayload;
    }
    if (sequence !== requestSequence) return;
    controller.signal.throwIfAborted();

    if ((!response || response.ok) && typeof payload.elevation === "number" && Number.isFinite(payload.elevation) && payload.unit === "m") {
      const generation = response && elevationGeneration(response.headers);
      if (generation && isElevation(payload)) {
        if (datasetMetadata && datasetMetadata.generation !== generation) datasetMetadata = undefined;
        saveElevation(query, generation, payload);
      }
      const verticalDatum = payload.verticalDatum && datumName(payload.verticalDatum);
      const source = sourceName(payload);
      const resolution = typeof payload.resolution === "number" ? `${payload.resolution} m ${source}` : "Metres";
      const datumLabel = verticalDatum === "source-defined" ? "Source vertical datum" : verticalDatum;
      const detail = datumLabel ? `${resolution} · ${datumLabel}` : resolution;
      showResult("success", detail, payload.elevation);
    } else {
      const code = response?.status === 429 ? "RATE_LIMITED" : payload.error?.code;
      showResult("error", unavailableMessage(code));
    }
  } catch {
    if (sequence === requestSequence) showResult("error", unavailableMessage(undefined));
  } finally {
    window.clearTimeout(timeout);
    if (request === controller) request = undefined;
  }
}

const viewer = element("viewer");
const pointMode = element<HTMLInputElement>("mode-point");
const routeMode = element<HTMLInputElement>("mode-route");
const sightMode = element<HTMLInputElement>("mode-sight");
const sunMode = element<HTMLInputElement>("mode-sun");
const currentMode = () => routeMode.checked ? "route" : sightMode.checked ? "sight" : sunMode.checked ? "sun" : "point";
const names = { datumName, sourceName };
const onStart = () => {
  userHasSelected = true;
  forgetLink();
};
// The tools draw into the same map layers, so each one reaches the map only while it is in use.
const profile = initializeProfile({ map: () => currentMode() === "route" || currentMode() === "point" ? map : undefined, onStart, names });
const sight = initializeSight({ map: () => currentMode() === "sight" ? map : undefined, onStart, names });
const sun = initializeSun({ map: () => currentMode() === "sun" ? map : undefined, onStart, names });

/** The address must not keep a link that no longer matches what the page shows. */
function forgetLink() {
  if (isLink(location.hash)) history.replaceState(null, "", location.pathname + location.search);
}

function openLink() {
  if (!isLink(location.hash)) return;
  const link = readLink(location.hash);
  if (!link) {
    linkBroken = true;
    mapMessage("This link is incomplete or damaged. Ask for it again, or choose a place yourself.");
    window.setTimeout(() => {
      linkBroken = false;
      mapMessage("");
    }, 10_000);
    return;
  }
  userHasSelected = true;
  ({ route: routeMode, sight: sightMode, sun: sunMode })[link.tool].checked = true;
  showMode();
  if (link.tool === "route") profile.openLink(link.points);
  else if (link.tool === "sight") sight.openLink(link.points, link.heights);
  else sun.openLink(link.points[0], link.day);
}

function showMode(fit = false) {
  const mode = currentMode();
  viewer.dataset.mode = mode;
  element("point-tool").hidden = mode !== "point";
  element("route-tool").hidden = mode !== "route";
  element("sight-tool").hidden = mode !== "sight";
  element("sun-tool").hidden = mode !== "sun";
  map?.setMode(mode);
  if (mode === "sight") {
    sight.restore(fit);
  } else if (mode === "sun") {
    sun.restore(fit);
  } else {
    map?.setSightMarks([]);
    profile.restore(false);
  }
}

for (const mode of [pointMode, routeMode, sightMode, sunMode]) mode.addEventListener("change", () => showMode());
viewer.addEventListener("input", forgetLink);
window.addEventListener("hashchange", openLink);

const dropHint = element("drop-hint");
const carriesFile = (event: DragEvent) => event.dataTransfer?.types.includes("Files") ?? false;
window.addEventListener("dragover", (event) => {
  if (!carriesFile(event)) return;
  event.preventDefault();
  dropHint.hidden = false;
});
window.addEventListener("dragleave", (event) => {
  if (event.relatedTarget === null) dropHint.hidden = true;
});
window.addEventListener("drop", (event) => {
  if (!carriesFile(event)) return;
  event.preventDefault();
  dropHint.hidden = true;
  const file = event.dataTransfer?.files[0];
  if (!file) return;
  routeMode.checked = true;
  showMode();
  void profile.openFile(file);
});

function mapSelection({ latitude, longitude }: Point) {
  const mode = currentMode();
  if (mode !== "point") {
    const point = { latitude: Number(latitude.toFixed(7)), longitude: Number(longitude.toFixed(7)) };
    if (mode === "route") profile.addPoint(point);
    else if (mode === "sight") sight.addPoint(point);
    else sun.setPlace(point);
    return;
  }
  userHasSelected = true;
  // Seven decimal places retain sufficient precision for the sub-metre source grids.
  latitudeInput.value = latitude.toFixed(7);
  longitudeInput.value = longitude.toFixed(7);
  void lookup({ latitude: latitudeInput.valueAsNumber, longitude: longitudeInput.valueAsNumber }, false);
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  userHasSelected = true;
  void lookup({ latitude: latitudeInput.valueAsNumber, longitude: longitudeInput.valueAsNumber }, true);
});

async function initializeMap() {
  try {
    const { createMap } = await import("./map");
    map = createMap(element("terrain-map"), mapSelection, (message) => {
      // The map clears its own message once it has loaded, but not the one about the link.
      if (message || !linkBroken) mapMessage(message);
    });
    setInitialMapView();
    map.setPoint(selected, userHasSelected && currentMode() === "point");
    profile.restore(true);
    showMode(true);
    if (!elevationUnit.hidden) map.setReading(`${elevationValue.textContent} m`);
  } catch {
    mapMessage("The map is unavailable in this browser. You can still enter coordinates.");
    profile.mapUnavailable();
    sight.mapUnavailable();
    sun.mapUnavailable();
  }
}

function setInitialMapView() {
  if (userHasSelected) return;
  if (globalDataset || usDataset || germanyDataset || germanyQuarterMetre || icelandDataset || regionalSources.size) map?.showWorldwide();
  else if (austrianDataset?.scope === "sample") map?.showViennaSample();
}

function showDatasetCoverage(datasets: Dataset[]) {
  austrianDataset = datasets.find((dataset) => dataset.id === "at1");
  germanyDataset = datasets.find((dataset) => dataset.id === "de-dgm1");
  germanyQuarterMetre = datasets.find((dataset) => dataset.id === "de-dgm025");
  usDataset = datasets.find((dataset) => dataset.id === "usgs3dep13");
  icelandDataset = datasets.find((dataset) => dataset.id === "is-dem");
  globalDataset = datasets.find((dataset) => dataset.id === "glo30");
  const regional = datasets.filter((dataset) => dataset.scope === "regional");
  regionalSources = new Map(regional.flatMap(({ sources }) => sources ?? []).map(({ id, name, producer }) => [id, name || producer]));
  if (!austrianDataset && !usDataset && !globalDataset && !germanyDataset && !germanyQuarterMetre && !icelandDataset && !regional.length) {
    throw new Error("Dataset inactive");
  }

  const regionalName = austrianDataset?.scope === "sample" ? "Vienna sample" : "Austria";
  const descriptions = [];
  if (globalDataset) descriptions.push(`Worldwide · ${globalDataset.resolution} m Copernicus elevation grid`);
  if (usDataset) descriptions.push(`United States · ${usDataset.resolution} m USGS terrain grid`);
  if (icelandDataset) descriptions.push(`Iceland · ${icelandDataset.resolution} m terrain grid · Mapterhorn`);
  if (germanyDataset) descriptions.push(`Germany · ${germanyDataset.resolution} m terrain grid · Mapterhorn`);
  if (germanyQuarterMetre) descriptions.push(`Baden-Württemberg · ${germanyQuarterMetre.resolution} m terrain grid · Mapterhorn`);
  if (austrianDataset) descriptions.push(`${regionalName} · ${austrianDataset.resolution} m terrain grid · BEV via Mapterhorn`);
  if (regional.length) descriptions.push(`${regionalSources.size} regional terrain sources · Mapterhorn`);
  if (regionalSources.has("dkfaroe")) descriptions.push("Faroe Islands · Data from the Faroese Environment Agency, Umhvørvisstovan");
  const activeRegions = [
    usDataset && "United States", icelandDataset && "Iceland", (germanyDataset || germanyQuarterMetre) && "Germany",
    austrianDataset && regionalName,
  ];
  mapArea.textContent = globalDataset ? "Worldwide" : regional.length ? "Regional coverage" : activeRegions.filter(Boolean).join(" and ");
  coverage.textContent = descriptions.join(" / ");
}

async function loadDatasetMetadata() {
  if (datasetMetadata && datasetMetadata.expiresAt > performance.now()) return datasetMetadata;
  metadataRequest ??= (async () => {
    const expiresAt = performance.now() + 30_000;
    const response = await fetch("/api", { cache: "no-cache", signal: AbortSignal.timeout(8_000) });
    if (!response.ok) throw new Error("Dataset metadata unavailable");
    const payload: { dataset?: Dataset; datasets?: Dataset[] } = await response.json();
    showDatasetCoverage(payload.datasets ?? (payload.dataset ? [payload.dataset] : []));
    datasetMetadata = { generation: elevationGeneration(response.headers), expiresAt };
    return datasetMetadata;
  })().finally(() => { metadataRequest = undefined; });
  return metadataRequest;
}

async function initializeDataset() {
  try {
    await loadDatasetMetadata();
    setInitialMapView();
    if (!userHasSelected) void lookup(selected, false);
  } catch {
    coverage.textContent = "Elevation data is currently unavailable.";
    if (requestSequence === 0) showResult("error", unavailableMessage("DATA_UNAVAILABLE"));
  }
}

showMode();
openLink();
void initializeMap();
void initializeDataset();
