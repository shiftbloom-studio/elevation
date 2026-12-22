import { continuousLongitudes, summarize } from "./route";
import type { Point } from "./map";
import type { Height, ProfilePoint, Run } from "./route";

const CHART_HEIGHT = 250;
const MARGIN = { top: 26, right: 12, bottom: 28, left: 52 };
export const SVG = "http://www.w3.org/2000/svg";

export type SourceNames = {
  datumName: (code: string) => string;
  sourceName: (height: Height) => string;
};
type Chart = {
  points: ProfilePoint[];
  runs: Run[];
  /** One height per point, drawn as a second line above the ground. */
  sight?: number[];
  /** A point of the ground to single out. */
  mark?: { index: number; label: string };
};

export function element<T extends HTMLElement>(id: string) {
  const target = document.getElementById(id);
  if (!target) throw new Error(`Missing element ${id}`);
  return target as T;
}

export function draw(parent: Element, name: string, attributes: Record<string, string | number>, text?: string) {
  const node = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
  if (text !== undefined) node.textContent = text;
  parent.append(node);
  return node;
}

export function metres(value: number) {
  const digits = Math.abs(value) < 100 ? 1 : 0;
  return `${new Intl.NumberFormat("en-GB", { maximumFractionDigits: digits }).format(value)} m`;
}

export function length(value: number) {
  if (value < 1_000) return metres(value);
  const digits = value < 10_000 ? 2 : value < 1_000_000 ? 1 : 0;
  return `${new Intl.NumberFormat("en-GB", { maximumFractionDigits: digits }).format(value / 1_000)} km`;
}

export function ticks(from: number, to: number, count: number) {
  const rough = (to - from) / count;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map((factor) => factor * power).find((candidate) => candidate >= rough)!;
  const values = [];
  for (let index = Math.ceil(from / step - 1e-9); index * step <= to + step * 1e-9; index += 1) values.push(index * step || 0);
  return values;
}

export function referenceName(height: Height, { datumName }: SourceNames) {
  return height.verticalDatum === "source-defined" ? "Reference not named" : datumName(height.verticalDatum);
}

export function fillFacts(list: HTMLElement, facts: [name: string, value: string][]) {
  list.replaceChildren(...facts.map(([name, value]) => {
    const fact = document.createElement("div");
    const term = document.createElement("dt");
    const detail = document.createElement("dd");
    term.textContent = name;
    detail.textContent = value;
    fact.append(term, detail);
    return fact;
  }));
}

export function fillNotes(container: HTMLElement, notes: string[]) {
  container.replaceChildren(...notes.map((note) => {
    const line = document.createElement("p");
    line.textContent = note;
    return line;
  }));
}

export function fillSources(table: HTMLTableSectionElement, points: ProfilePoint[], runs: Run[], names: SourceNames) {
  table.replaceChildren(...runs.map((run) => {
    const row = document.createElement("tr");
    const grids = new Set<string>();
    for (let index = run.from; index <= run.to; index += 1) {
      const { height } = points[index];
      if (height) grids.add(`${height.resolution} m, ${names.sourceName(height)}`);
    }
    const { height } = points[run.from];
    const range = run.from === run.to ? length(points[run.from].distance)
      : `${length(points[run.from].distance)} to ${length(points[run.to].distance)}`;
    for (const text of [range, height ? referenceName(height, names) : "No terrain data", [...grids].join("; ") || "–"]) {
      const cell = document.createElement("td");
      cell.textContent = text;
      row.append(cell);
    }
    return row;
  }));
}

/** A height chart that reads single points by pointer or arrow keys. */
export function createHeightChart(
  container: HTMLElement,
  readout: HTMLElement,
  names: SourceNames,
  onSelect: (position: Point | undefined) => void,
) {
  const patternId = `${container.id}-no-data`;
  let shown: Chart | undefined;
  let drawnLongitudes: number[] = [];
  let selected: number | undefined;
  let scaleX = (_distance: number) => 0;
  let scaleY = (_elevation: number) => 0;

  function renderChart() {
    if (!shown || !container.clientWidth) return;
    const { points, runs, sight, mark } = shown;
    const width = container.clientWidth;
    const summary = summarize(points, runs);
    const { distance } = summary;
    const lowest = Math.min(summary.lowest, ...sight ?? []);
    const highest = Math.max(summary.highest, ...sight ?? []);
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
    const pattern = draw(draw(svg, "defs", {}), "pattern", { id: patternId, width: 6, height: 6, patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)" });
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
        draw(svg, "rect", { x, y: MARGIN.top, width: gap, height: floor - MARGIN.top, fill: `url(#${patternId})` });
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
      const label = `${referenceName(points[run.from].height!, names)}`;
      if (runs.length > 1 && end - start > label.length * 7 + 14) draw(svg, "text", { x: start + 7, y: MARGIN.top - 9 }, label);
    });

    if (sight) {
      draw(svg, "path", { d: `M${points.map((point, index) => `${scaleX(point.distance).toFixed(1)} ${scaleY(sight[index]).toFixed(1)}`).join("L")}`, class: "sight" });
    }
    if (mark) {
      const x = scaleX(points[mark.index].distance);
      const half = mark.label.length * 3.7;
      const y = scaleY(points[mark.index].height!.elevation);
      draw(svg, "line", { x1: x, x2: x, y1: MARGIN.top - 4, y2: y, class: "mark-line" });
      draw(svg, "circle", { cx: x, cy: y, r: 5, class: "mark" });
      draw(svg, "text", { x: Math.max(half, Math.min(width - half, x)), y: MARGIN.top - 9, "text-anchor": "middle", class: "mark-label" }, mark.label);
    }

    draw(svg, "line", { y1: MARGIN.top, y2: floor, class: "cursor", visibility: "hidden" });
    draw(svg, "circle", { r: 5, class: "cursor-dot", visibility: "hidden" });
    container.replaceChildren(svg);
    showCursor();
  }

  function describe({ distance, height }: ProfilePoint) {
    return height
      ? `${length(distance)}: ${height.elevation.toLocaleString("en-GB", { maximumFractionDigits: 2 })} m, ${referenceName(height, names)}`
      : `${length(distance)}: no terrain data`;
  }

  function showCursor() {
    const line = container.querySelector(".cursor");
    const dot = container.querySelector(".cursor-dot");
    const point = selected === undefined ? undefined : shown?.points[selected];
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
    if (!shown) return;
    selected = index;
    const point = index === undefined ? undefined : shown.points[index];
    readout.textContent = point ? describe(point) : "Point at the profile to read a height and see the place on the map.";
    container.setAttribute("aria-valuemax", String(shown.points.length - 1));
    container.setAttribute("aria-valuenow", String(index ?? 0));
    container.setAttribute("aria-valuetext", describe(point ?? shown.points[0]));
    onSelect(point && { latitude: point.latitude, longitude: drawnLongitudes[index!] });
    showCursor();
  }

  function selectAt(event: PointerEvent) {
    if (!shown) return;
    const x = event.clientX - container.getBoundingClientRect().left;
    let nearest = 0;
    shown.points.forEach((point, index) => {
      if (Math.abs(scaleX(point.distance) - x) < Math.abs(scaleX(shown!.points[nearest].distance) - x)) nearest = index;
    });
    select(nearest);
  }

  container.addEventListener("pointermove", selectAt);
  container.addEventListener("pointerdown", selectAt);
  container.addEventListener("pointerleave", (event) => { if (event.pointerType === "mouse") select(undefined); });
  container.addEventListener("keydown", (event) => {
    if (!shown) return;
    const last = shown.points.length - 1;
    const current = selected ?? 0;
    const target = {
      ArrowRight: current + 1, ArrowUp: current + 1, ArrowLeft: current - 1, ArrowDown: current - 1,
      PageUp: current + 10, PageDown: current - 10, Home: 0, End: last,
    }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    select(Math.max(0, Math.min(last, target)));
  });
  new ResizeObserver(renderChart).observe(container);

  return {
    show(chart: Chart) {
      shown = chart;
      drawnLongitudes = continuousLongitudes(chart.points);
      select(undefined);
      renderChart();
    },
    select,
    clear() {
      shown = undefined;
      selected = undefined;
      onSelect(undefined);
    },
  };
}
