import type { Point, createMap } from "./map";
import { MAX_SAMPLES, RouteError, continuousLongitudes, profileCsv, readGpx, sampleRoute, splitRuns, summarize } from "./route";
import type { Height, ProfilePoint, RoutePoint, Run } from "./route";

const BATCH = 32;
const PARALLEL = 4;
const MAX_FILE_BYTES = 25_000_000;
const CHART_HEIGHT = 250;
const MARGIN = { top: 26, right: 12, bottom: 28, left: 52 };
const SVG = "http://www.w3.org/2000/svg";

type Options = {
  map: () => ReturnType<typeof createMap> | undefined;
  onStart: () => void;
  datumName: (code: string) => string;
  sourceName: (height: Height) => string;
};

function element<T extends HTMLElement>(id: string) {
  const target = document.getElementById(id);
  if (!target) throw new Error(`Missing element ${id}`);
  return target as T;
}

function draw(parent: Element, name: string, attributes: Record<string, string | number>, text?: string) {
  const node = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
  if (text !== undefined) node.textContent = text;
  parent.append(node);
  return node;
}

function metres(value: number) {
  const digits = Math.abs(value) < 100 ? 1 : 0;
  return `${new Intl.NumberFormat("en-GB", { maximumFractionDigits: digits }).format(value)} m`;
}

function length(value: number) {
  if (value < 1_000) return metres(value);
  const digits = value < 10_000 ? 2 : value < 1_000_000 ? 1 : 0;
  return `${new Intl.NumberFormat("en-GB", { maximumFractionDigits: digits }).format(value / 1_000)} km`;
}

function ticks(from: number, to: number, count: number) {
  const rough = (to - from) / count;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map((factor) => factor * power).find((candidate) => candidate >= rough)!;
  const values = [];
  for (let index = Math.ceil(from / step - 1e-9); index * step <= to + step * 1e-9; index += 1) values.push(index * step || 0);
  return values;
}

function pause(seconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(resolve, seconds * 1_000);
    signal.addEventListener("abort", () => { window.clearTimeout(timer); reject(signal.reason); }, { once: true });
  });
}

export function initializeProfile({ map, onStart, datumName, sourceName }: Options) {
  const instructions = element("route-help");
  const showButton = element<HTMLButtonElement>("route-show");
  const undoButton = element<HTMLButtonElement>("route-undo");
  const clearButton = element<HTMLButtonElement>("route-clear");
  const fileInput = element<HTMLInputElement>("route-file");
  const status = element("route-status");
  const panel = element("profile");
  const title = element("profile-title");
  const facts = element("profile-facts");
  const notes = element("profile-notes");
  const readout = element("profile-readout");
  const chart = element("profile-chart");
  const sources = element("profile-sources");

  let lines: Point[][] = [];
  let fileName: string | undefined;
  let request: AbortController | undefined;
  let profile: { points: ProfilePoint[]; runs: Run[]; drawnLongitudes: number[] } | undefined;
  /** Changes with every new route or file, so that a file still being read cannot replace a newer one. */
  let routeVersion = 0;
  let selected: number | undefined;

  function say(message: string, error = false) {
    status.textContent = message;
    status.dataset.state = error ? "error" : "";
  }

  function closeProfile() {
    request?.abort();
    request = undefined;
    profile = undefined;
    selected = undefined;
    panel.hidden = true;
    map()?.setRoutePosition(undefined);
  }

  function showRoute() {
    const points = lines[0]?.length ?? 0;
    showButton.disabled = fileName === undefined && points < 2;
    undoButton.disabled = fileName !== undefined || points === 0;
    clearButton.disabled = points === 0;
    map()?.setRoute(lines, fileName === undefined);
  }

  function setRoute(next: Point[][], name?: string) {
    routeVersion += 1;
    closeProfile();
    lines = next;
    fileName = name;
    showRoute();
  }

  function addPoint(point: Point) {
    if (fileName !== undefined) {
      say(`${fileName} is open. Clear the route to draw your own.`);
      return;
    }
    const points = lines[0] ?? [];
    const last = points.at(-1);
    if (last?.latitude === point.latitude && last.longitude === point.longitude) return;
    onStart();
    setRoute([[...points, point]]);
    say(points.length === 0 ? "Start set. Add the next point." : `${points.length + 1} points on the map.`);
  }

  async function lookUp(points: RoutePoint[], signal: AbortSignal) {
    const batches = Array.from({ length: Math.ceil(points.length / BATCH) }, (_, index) => index * BATCH);
    const heights: (Height | null)[] = Array(points.length).fill(null);
    let done = 0;
    let next = 0;
    say(`Looking up ${points.length} heights…`);

    const work = async () => {
      while (next < batches.length) {
        const start = batches[next];
        next += 1;
        const batch = points.slice(start, start + BATCH);
        const body = JSON.stringify({ locations: batch.map(({ latitude, longitude }) => ({ latitude, longitude })) });
        for (let attempt = 0; ; attempt += 1) {
          const response = await fetch("/api/elevation", {
            method: "POST", headers: { "Content-Type": "application/json" }, body,
            signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
          });
          if (response.status === 429 && attempt < 2) {
            const wait = Math.min(20, Math.max(1, Number(response.headers.get("Retry-After")) || 10));
            say(`Too many requests at once. Continuing in ${wait} seconds…`);
            await pause(wait, signal);
            continue;
          }
          if (response.status === 429) throw new RouteError("Too many requests. Wait a moment and try again.");
          if (response.status === 503) throw new RouteError("The elevation dataset is currently unavailable.");
          if (!response.ok) throw new Error(`Lookup failed with ${response.status}`);
          const { results } = await response.json() as { results: (Partial<Height> & { error?: { code?: string } })[] };
          if (results.length !== batch.length) throw new Error("Incomplete batch");
          results.forEach((result, index) => {
            if (result.error?.code === "NO_DATA") return;
            if (typeof result.elevation !== "number" || !Number.isFinite(result.elevation)) throw new Error("Unreadable height");
            heights[start + index] = result as Height;
          });
          break;
        }
        done += batch.length;
        say(`Looking up heights: ${done} of ${points.length}…`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL, batches.length) }, work));
    return points.map((point, index): ProfilePoint => ({ ...point, height: heights[index] }));
  }

  async function showProfile() {
    closeProfile();
    const controller = new AbortController();
    request = controller;
    showButton.disabled = true;
    try {
      const points = await lookUp(sampleRoute(lines), controller.signal);
      if (request !== controller) return;
      if (points.every(({ height }) => height === null)) {
        say("No terrain data is available along this route.", true);
        return;
      }
      profile = { points, runs: splitRuns(points), drawnLongitudes: continuousLongitudes(points) };
      say("");
      renderProfile();
    } catch (error) {
      if (request !== controller) return;
      say(error instanceof RouteError ? error.message : "Could not look up the route. Try again in a moment.", true);
      controller.abort();
    } finally {
      if (request === controller) {
        request = undefined;
        showButton.disabled = false;
      }
    }
  }

  async function openFile(file: File) {
    onStart();
    routeVersion += 1;
    const version = routeVersion;
    let route: Point[][];
    try {
      if (file.size > MAX_FILE_BYTES) throw new RouteError("This file is larger than 25 MB.");
      const text = await file.text();
      if (version !== routeVersion) return;
      route = readGpx(text);
      // Refuses an unusable route while the current one is still in place.
      sampleRoute(route);
    } catch (error) {
      if (version !== routeVersion) return;
      say(error instanceof RouteError ? error.message : "This file could not be opened.", true);
      return;
    }
    setRoute(route, file.name);
    map()?.showRoute();
    await showProfile();
  }

  function referenceName(height: Height) {
    return height.verticalDatum === "source-defined" ? "Reference not named" : datumName(height.verticalDatum);
  }

  function renderProfile() {
    if (!profile) return;
    const { points, runs } = profile;
    const { distance, climb, descent, lowest, highest } = summarize(points, runs);
    title.textContent = fileName ?? "Height profile";
    facts.replaceChildren(...[
      ["Distance", length(distance)], ["Climb", metres(climb)], ["Descent", metres(descent)],
      ["Lowest", metres(lowest)], ["Highest", metres(highest)],
    ].map(([name, value]) => {
      const fact = document.createElement("div");
      const term = document.createElement("dt");
      const detail = document.createElement("dd");
      term.textContent = name;
      detail.textContent = value;
      fact.append(term, detail);
      return fact;
    }));

    const pairs = runs.slice(1).map((run, index) => [runs[index], run]);
    const steps = pairs.filter(([a, b]) => a.part === b.part && a.system !== null && b.system !== null).length;
    const gaps = runs.filter(({ system }) => system === null).length;
    const parts = points.at(-1)!.part + 1;
    const texts = [`${points.length} points, about ${length(distance / (points.length - parts))} apart. Climb and descent add up the changes from point to point, so shorter bumps are missing.`];
    if (steps) texts.push(`The height system changes ${steps === 1 ? "once" : `${steps} times`} on this route. The line stops there, and the step does not count as climb or descent.`);
    if (gaps) texts.push(`${gaps === 1 ? "One stretch has" : `${gaps} stretches have`} no terrain data. Climb and descent leave ${gaps === 1 ? "it" : "them"} out.`);
    if (parts > 1) texts.push(`The track has ${parts} separate parts. The way between them is not measured.`);
    notes.replaceChildren(...texts.map((text) => {
      const line = document.createElement("p");
      line.textContent = text;
      return line;
    }));

    sources.replaceChildren(...runs.map((run) => {
      const row = document.createElement("tr");
      const grids = new Set<string>();
      for (let index = run.from; index <= run.to; index += 1) {
        const { height } = points[index];
        if (height) grids.add(`${height.resolution} m, ${sourceName(height)}`);
      }
      const { height } = points[run.from];
      const range = run.from === run.to ? length(points[run.from].distance)
        : `${length(points[run.from].distance)} to ${length(points[run.to].distance)}`;
      for (const text of [range, height ? referenceName(height) : "No terrain data", [...grids].join("; ") || "–"]) {
        const cell = document.createElement("td");
        cell.textContent = text;
        row.append(cell);
      }
      return row;
    }));

    panel.hidden = false;
    select(undefined);
    renderChart();
    panel.scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }

  let scaleX = (_distance: number) => 0;
  let scaleY = (_elevation: number) => 0;

  function renderChart() {
    if (!profile || !chart.clientWidth) return;
    const { points, runs } = profile;
    const width = chart.clientWidth;
    const { distance, lowest, highest } = summarize(points, runs);
    // Flat ground keeps looking flat: the scale never spans less than 10 m.
    const padding = Math.max((highest - lowest) * .08, (10 - (highest - lowest)) / 2, 0);
    const bottom = lowest - padding;
    const top = highest + padding;
    const right = width - MARGIN.right;
    const floor = CHART_HEIGHT - MARGIN.bottom;
    scaleX = (value) => MARGIN.left + value / distance * (right - MARGIN.left);
    scaleY = (value) => floor - (value - bottom) / (top - bottom) * (floor - MARGIN.top);

    const svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("width", String(width));
    svg.setAttribute("height", String(CHART_HEIGHT));
    svg.setAttribute("aria-hidden", "true");
    const pattern = draw(draw(svg, "defs", {}), "pattern", { id: "no-data", width: 6, height: 6, patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)" });
    draw(pattern, "line", { x1: 0, x2: 0, y1: 0, y2: 6, class: "hatch" });

    for (const value of ticks(bottom, top, 4)) {
      const y = scaleY(value);
      draw(svg, "line", { x1: MARGIN.left, x2: right, y1: y, y2: y, class: "grid" });
      draw(svg, "text", { x: MARGIN.left - 8, y: y + 4, "text-anchor": "end" }, value.toLocaleString("en-GB"));
    }
    const kilometres = distance >= 1_000;
    const unit = kilometres ? 1_000 : 1;
    for (const value of ticks(0, distance / unit, Math.max(2, Math.floor(width / 130)))) {
      const x = scaleX(value * unit);
      if (x > right - 34) continue;
      draw(svg, "text", { x, y: CHART_HEIGHT - 8, "text-anchor": value ? "middle" : "start" }, Number(value.toPrecision(12)).toLocaleString("en-GB"));
    }
    draw(svg, "text", { x: right, y: CHART_HEIGHT - 8, "text-anchor": "end" }, kilometres ? "km" : "m");

    runs.forEach((run, index) => {
      const before = runs[index - 1];
      const after = runs[index + 1];
      if (run.system === null) {
        const from = before?.part === run.part ? points[before.to] : points[run.from];
        const to = after?.part === run.part ? points[after.from] : points[run.to];
        const x = scaleX(from.distance);
        const gap = Math.max(2, scaleX(to.distance) - x);
        draw(svg, "rect", { x, y: MARGIN.top, width: gap, height: floor - MARGIN.top, fill: "url(#no-data)" });
        if (gap > 60) draw(svg, "text", { x: x + gap / 2, y: MARGIN.top - 9, "text-anchor": "middle" }, "No data");
        return;
      }

      const path = points.slice(run.from, run.to + 1).map((point) => `${scaleX(point.distance).toFixed(1)} ${scaleY(point.height!.elevation).toFixed(1)}`);
      const start = scaleX(points[run.from].distance);
      const end = scaleX(points[run.to].distance);
      if (path.length > 1) {
        draw(svg, "path", { d: `M${path.join("L")}L${end.toFixed(1)} ${floor}L${start.toFixed(1)} ${floor}Z`, class: "ground" });
        draw(svg, "path", { d: `M${path.join("L")}`, class: "height" });
      } else {
        draw(svg, "circle", { cx: start, cy: scaleY(points[run.from].height!.elevation), r: 2.5, class: "single" });
      }

      if (before && before.system !== null) {
        const x = scaleX((points[before.to].distance + points[run.from].distance) / 2);
        draw(svg, "line", { x1: x, x2: x, y1: MARGIN.top - 20, y2: floor, class: "step" });
      }
      const label = `${referenceName(points[run.from].height!)}`;
      if (runs.length > 1 && end - start > label.length * 7 + 14) draw(svg, "text", { x: start + 7, y: MARGIN.top - 9 }, label);
    });

    draw(svg, "line", { y1: MARGIN.top, y2: floor, class: "cursor", visibility: "hidden" });
    draw(svg, "circle", { r: 5, class: "cursor-dot", visibility: "hidden" });
    chart.replaceChildren(svg);
    showCursor();
  }

  function describe({ distance, height }: ProfilePoint) {
    return height
      ? `${length(distance)}: ${height.elevation.toLocaleString("en-GB", { maximumFractionDigits: 2 })} m, ${referenceName(height)}`
      : `${length(distance)}: no terrain data`;
  }

  function showCursor() {
    const line = chart.querySelector(".cursor");
    const dot = chart.querySelector(".cursor-dot");
    const point = selected === undefined ? undefined : profile?.points[selected];
    line?.setAttribute("visibility", point ? "visible" : "hidden");
    dot?.setAttribute("visibility", point?.height ? "visible" : "hidden");
    if (!point) return;
    const x = scaleX(point.distance);
    line?.setAttribute("x1", String(x));
    line?.setAttribute("x2", String(x));
    dot?.setAttribute("cx", String(x));
    if (point.height) dot?.setAttribute("cy", String(scaleY(point.height.elevation)));
  }

  function select(index: number | undefined) {
    if (!profile) return;
    selected = index;
    const point = index === undefined ? undefined : profile.points[index];
    readout.textContent = point ? describe(point) : "Point at the profile to read a height and see the place on the map.";
    chart.setAttribute("aria-valuemax", String(profile.points.length - 1));
    chart.setAttribute("aria-valuenow", String(index ?? 0));
    chart.setAttribute("aria-valuetext", describe(point ?? profile.points[0]));
    map()?.setRoutePosition(point && { latitude: point.latitude, longitude: profile.drawnLongitudes[index!] });
    showCursor();
  }

  function selectAt(event: PointerEvent) {
    if (!profile) return;
    const x = event.clientX - chart.getBoundingClientRect().left;
    let nearest = 0;
    profile.points.forEach((point, index) => {
      if (Math.abs(scaleX(point.distance) - x) < Math.abs(scaleX(profile!.points[nearest].distance) - x)) nearest = index;
    });
    select(nearest);
  }

  chart.addEventListener("pointermove", selectAt);
  chart.addEventListener("pointerdown", selectAt);
  chart.addEventListener("pointerleave", (event) => { if (event.pointerType === "mouse") select(undefined); });
  chart.addEventListener("keydown", (event) => {
    if (!profile) return;
    const last = profile.points.length - 1;
    const current = selected ?? 0;
    const target = {
      ArrowRight: current + 1, ArrowUp: current + 1, ArrowLeft: current - 1, ArrowDown: current - 1,
      PageUp: current + 10, PageDown: current - 10, Home: 0, End: last,
    }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    select(Math.max(0, Math.min(last, target)));
  });
  new ResizeObserver(renderChart).observe(chart);

  showButton.addEventListener("click", () => void showProfile());
  undoButton.addEventListener("click", () => {
    const points = (lines[0] ?? []).slice(0, -1);
    setRoute(points.length ? [points] : []);
    say(points.length ? `${points.length} ${points.length === 1 ? "point" : "points"} on the map.` : "");
  });
  clearButton.addEventListener("click", () => {
    setRoute([]);
    say("");
  });
  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    if (file) void openFile(file);
    fileInput.value = "";
  });
  element("profile-csv").addEventListener("click", () => {
    if (!profile) return;
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([profileCsv(profile.points)], { type: "text/csv" }));
    link.download = "height-profile.csv";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
  });

  element("route-limit").textContent = String(MAX_SAMPLES);
  element("drop-limit").textContent = String(MAX_SAMPLES);

  return {
    addPoint,
    openFile,
    /** Draws the current route once the map has loaded. */
    restore() {
      showRoute();
      if (lines.length) map()?.showRoute();
    },
    mapUnavailable() {
      instructions.textContent = "The map is unavailable in this browser. You can still open a GPX file.";
    },
  };
}
