import { SVG, draw, element, fillFacts, fillNotes, length, metres, referenceName, ticks } from "./chart";
import type { SourceNames } from "./chart";
import { lookUpHeights } from "./heights";
import { copyLink } from "./link";
import type { Point, createMap } from "./map";
import { RouteError, heightSystem } from "./route";
import { SURFACE_SOURCES } from "./sight-view";
import { EYE_HEIGHT, daylight, highest, margin, pointAt, readSun, upperEdge } from "./sun";
import type { Ray, SunDay, SunSpan } from "./sun";

const CHART_HEIGHT = 250;
const MARGIN = { top: 26, right: 12, bottom: 44, left: 40 };
const HOUR = 3_600_000;
const STEP = 5 * 60_000;
const FULL_DAY = 23.9 * HOUR;
/** Closer than this, in degrees, small errors in the terrain data decide the answer. */
const CLOSE_CALL = .3;
const DIRECTIONS = ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"];

type Options = {
  map: () => ReturnType<typeof createMap> | undefined;
  onStart: () => void;
  names: SourceNames;
};
type Moment = { time: number; azimuth: number; sun: number; ground: number | null; ray: Ray };

const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
const longDate = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
const direction = (azimuth: number) => DIRECTIONS[Math.round(azimuth / 45) % 8];
const degrees = (angle: number) => `${angle.toLocaleString("en-GB", { maximumFractionDigits: 1, signDisplay: "negative" })}°`;
const between = ({ from, to }: SunSpan) => `from about ${clock.format(from)} to ${clock.format(to)}`;
const list = (parts: string[]) => new Intl.ListFormat("en-GB").format(parts);

function hoursAndMinutes(duration: number) {
  const minutes = Math.round(duration / 60_000);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

export function initializeSun({ map, onStart, names }: Options) {
  const instructions = element("sun-help");
  const form = element<HTMLFormElement>("sun-form");
  const dayInput = element<HTMLInputElement>("sun-day");
  const findButton = element<HTMLButtonElement>("sun-find");
  const linkButton = element<HTMLButtonElement>("sun-link");
  const status = element("sun-status");
  const panel = element("sun");
  const title = element("sun-title");
  const answer = element("sun-answer");
  const facts = element("sun-facts");
  const notes = element("sun-notes");
  const figure = element("sun-figure");
  const readout = element("sun-readout");
  const container = element("sun-chart");
  const sources = element<HTMLTableSectionElement>("sun-sources");

  let place: Point | undefined;
  let request: AbortController | undefined;
  let shown: SunDay | undefined;
  let moments: Moment[] = [];
  let selected: number | undefined;
  let scaleX = (_time: number) => 0;
  let scaleY = (_angle: number) => 0;

  const now = new Date();
  dayInput.value = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")].join("-");

  function say(message: string, error = false) {
    status.textContent = message;
    status.dataset.state = error ? "error" : "";
  }

  function closeAnswer() {
    request?.abort();
    request = undefined;
    shown = undefined;
    moments = [];
    panel.hidden = true;
    select(undefined);
  }

  /** The ridge that hides the sun right before it appears, or right after it is gone. None when no ground is known to do so. */
  function ridge(sunny: SunSpan | undefined, side: -1 | 1) {
    if (!shown || !place || !sunny) return;
    if (shown.spans[shown.spans.indexOf(sunny) + side]?.state !== "shade") return;
    const ray = side < 0
      ? shown.rays.findLast((one) => one.time <= sunny.from && margin(one) >= 0)
      : shown.rays.find((one) => one.time >= sunny.to && margin(one) >= 0);
    return ray && pointAt(place, ray.azimuth, highest(ray).distance);
  }

  function drawMap() {
    const sunny = shown?.spans.filter(({ state }) => state === "sun") ?? [];
    const first = ridge(sunny[0], -1);
    const last = ridge(sunny.at(-1), 1);
    map()?.setRoute(place ? [first, last].filter((end) => end !== undefined).map((end) => [place!, end]) : [], false);
    map()?.setSightMarks([
      ...place ? [{ point: place, label: "", blocked: false }] : [],
      ...first ? [{ point: first, label: "First sun", blocked: true }] : [],
      ...last ? [{ point: last, label: "Last sun", blocked: true }] : [],
    ]);
  }

  function setPlace(point: Point) {
    closeAnswer();
    place = point;
    findButton.disabled = false;
    linkButton.disabled = false;
    say(`${point.latitude.toFixed(4)}, ${point.longitude.toFixed(4)} is set.`);
    drawMap();
  }

  async function find() {
    if (!place) return;
    closeAnswer();
    drawMap();
    const controller = new AbortController();
    request = controller;
    findButton.disabled = true;
    let read = 0;
    try {
      const day = await readSun(place, dayInput.value, async (points) => {
        const found = await lookUpHeights(points, controller.signal, say, (done) => `Reading the ground around this place: ${read + done} points so far…`);
        read += points.length;
        return found;
      });
      if (request !== controller) return;
      if (!day) {
        say("There is no terrain data at this place.", true);
        return;
      }
      shown = day;
      say("");
      showAnswer();
    } catch (error) {
      if (request !== controller) return;
      say(error instanceof RouteError ? error.message : "Could not look up the ground around this place. Try again in a moment.", true);
      controller.abort();
    } finally {
      if (request === controller) {
        request = undefined;
        findButton.disabled = false;
      }
    }
  }

  function describeDay({ rays, spans }: SunDay): [title: string, answer: string] {
    const date = longDate.format(Date.parse(dayInput.value));
    if (!spans.length) return ["The sun does not rise here on this day", `On ${date} it stays below the horizon.`];
    const sunny = spans.filter(({ state }) => state === "sun");
    const unknown = spans.filter(({ state }) => state === "unknown");
    const gaps = unknown.length ? ` There is no terrain data in the direction of the sun ${list(unknown.map(between))}, so whether something hides it then is unknown. Open sea often has no data.` : "";
    if (!sunny.length) {
      if (unknown.length) {
        const dark = spans.length > unknown.length ? "the ground hides the sun for part of the day." : "there is no answer.";
        return ["No full answer for this day", `On ${date} ${dark}${gaps}`];
      }
      const closest = rays.reduce((best, ray) => margin(ray) < margin(best) ? ray : best);
      const close = margin(closest) < CLOSE_CALL ? " That is close: small errors in the terrain data can turn the answer around." : "";
      return ["No sun here on this day", `On ${date} the ground hides the sun all day. It comes closest at about ${clock.format(closest.time)}, ${margin(closest) < .05 ? "right at the ridge" : `${degrees(margin(closest))} behind the ridge`}.${close}`];
    }
    const first = sunny[0];
    const last = sunny.at(-1)!;
    const shade = spans.filter(({ state, from, to }) => state === "shade" && from >= first.to && to <= last.from);
    if (spans.at(-1)!.to - spans[0].from > FULL_DAY) {
      const dark = spans.filter(({ state }) => state === "shade");
      return ["The sun does not set here on this day", `On ${date} ${dark.length ? `the ground hides it ${list(dark.map(between))}.` : "nothing in the ground hides it either."}${gaps}`];
    }
    const certain = !unknown.some(({ to }) => to <= first.from);
    const hidden = shade.length ? ` In between, the ground hides it ${list(shade.map(between))}.` : "";
    const best = rays.reduce((lowest, ray) => ray.samples.every(({ angle }) => angle !== null) ? Math.min(lowest, margin(ray)) : lowest, 0);
    const close = -best < CLOSE_CALL ? " The sun only just clears the ridge. Small errors in the terrain data can turn the answer around." : "";
    return [
      certain ? `First sun at about ${clock.format(first.from)}` : `Sun from about ${clock.format(first.from)}, perhaps earlier`,
      `On ${date} ${unknown.some(({ from }) => from >= last.to) ? "the sun is surely in view until" : "the last sun is at"} about ${clock.format(last.to)}.${hidden}${gaps}${close}`,
    ];
  }

  function showAnswer() {
    if (!shown || !place) return;
    const { rays, spans, points } = shown;
    [title.textContent, answer.textContent] = describeDay(shown);
    const sunny = spans.filter(({ state }) => state === "sun");
    const flat = daylight(dayInput.value, place, 0);
    const total = sunny.reduce((sum, { from, to }) => sum + to - from, 0);
    const open = spans.some(({ state }) => state === "unknown");
    fillFacts(facts, [
      ["Time in the sun", total ? `${open ? "at least " : ""}${hoursAndMinutes(total)}` : open ? "Unknown" : "None"],
      ...flat && flat.to - flat.from < FULL_DAY ? [["Over flat land", `${clock.format(flat.from)} to ${clock.format(flat.to)}`] as [string, string]] : [],
      ["Ground here", metres(points[0].height!.elevation)],
    ]);

    const known = points.flatMap(({ height }) => height ?? []);
    const surface = known.some(({ dataset, sourceId }) => SURFACE_SOURCES.has(dataset) || SURFACE_SOURCES.has(sourceId ?? ""));
    const systems = new Set(known.map(heightSystem)).size;
    fillNotes(notes, [
      `Times are in the time zone of this device, ${clock.resolvedOptions().timeZone}.`,
      "Bare-ground models leave out trees and buildings. They can keep the sun away for longer.",
      ...surface ? ["Part of the ground comes from a surface model. Its coarse cells can already hold trees and roofs."] : [],
      ...rays.length ? [`The ground was read at ${points.length.toLocaleString("en-GB")} points, most of them on ridges that could hide the sun. A narrow peak can still be missed, and where the sun skims along a ridge, a few metres of ground move the time by many minutes. Away from the first and last sun the drawn skyline is rough.`] : [],
      ...systems > 1 ? [`The heights come from ${systems} height systems, which can lie a metre or two apart. That hardly matters for distant mountains but can move the time when a hill is close.`] : [],
      ...rays.length ? [`The times are for the upper edge of the sun, seen ${EYE_HEIGHT} m above the ground through average air.`] : [],
    ]);

    const grids = new Map<string, { grid: string; reference: string; count: number }>();
    for (const { height } of points) {
      const grid = height ? `${height.resolution} m, ${names.sourceName(height)}` : "No terrain data";
      const reference = height ? referenceName(height, names) : "–";
      const row = grids.get(grid + reference) ?? { grid, reference, count: 0 };
      row.count += 1;
      grids.set(grid + reference, row);
    }
    sources.replaceChildren(...[...grids.values()].sort((a, b) => b.count - a.count).map(({ grid, reference, count }) => {
      const row = document.createElement("tr");
      for (const text of [grid, reference, String(count)]) row.insertCell().textContent = text;
      return row;
    }));

    moments = readMoments(rays);
    figure.hidden = moments.length === 0;
    panel.hidden = false;
    select(undefined);
    renderChart();
    drawMap();
    // Leaves room for the labels beside the two ridges.
    map()?.showRoute(60);
    panel.scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }

  function readMoments(rays: Ray[]): Moment[] {
    if (!rays.length || !shown || !place) return [];
    const ground = shown.points[0].height!.elevation;
    const times = new Set(rays.map(({ time }) => time));
    for (let time = rays[0].time; time < rays.at(-1)!.time; time += STEP) times.add(time);
    let next = 1;
    return [...times].sort((a, b) => a - b).map((time) => {
      while (next < rays.length - 1 && rays[next].time < time) next += 1;
      const [a, b] = [rays[next - 1], rays[next]];
      const share = (time - a.time) / (b.time - a.time);
      const [low, high] = [highest(a).angle, highest(b).angle];
      const angle = low === null || high === null ? null : low + (high - low) * share;
      return { time, ...upperEdge(time, place!, ground), ground: angle, ray: share < .5 ? a : b };
    });
  }

  function renderChart() {
    if (!shown || !moments.length || !container.clientWidth) return;
    const width = container.clientWidth;
    const right = width - MARGIN.right;
    const floor = CHART_HEIGHT - MARGIN.bottom;
    const from = moments[0].time;
    const to = moments.at(-1)!.time;
    const angles = moments.flatMap(({ sun, ground }) => ground === null ? [sun] : [sun, ground]);
    const lowest = Math.min(0, ...angles);
    const top = Math.max(5, ...angles) * 1.08;
    scaleX = (time) => MARGIN.left + (time - from) / (to - from) * (right - MARGIN.left);
    scaleY = (angle) => floor - (angle - lowest) / (top - lowest) * (floor - MARGIN.top);
    const path = (points: [number, number][]) => `M${points.map(([time, angle]) => `${scaleX(time).toFixed(1)} ${scaleY(angle).toFixed(1)}`).join("L")}`;

    const svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("width", String(width));
    svg.setAttribute("height", String(CHART_HEIGHT));
    svg.setAttribute("aria-hidden", "true");
    const pattern = draw(draw(svg, "defs", {}), "pattern", { id: "sun-no-data", width: 6, height: 6, patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)" });
    draw(pattern, "line", { x1: 0, x2: 0, y1: 0, y2: 6, class: "hatch" });

    for (const value of ticks(lowest, top, 4)) {
      const y = scaleY(value);
      draw(svg, "line", { x1: MARGIN.left, x2: right, y1: y, y2: y, class: "grid" });
      draw(svg, "text", { x: MARGIN.left - 8, y: y + 4, "text-anchor": "end" }, `${value}°`);
    }
    // Whole hours of the clock on this device, also where its time zone is off by half an hour.
    const every = [1, 2, 3, 4, 6].find((hours) => (right - MARGIN.left) / ((to - from) / HOUR / hours) > 58) ?? 6;
    const start = new Date(from);
    start.setMinutes(0, 0, 0);
    for (let time = start.getTime(); time <= to; time += HOUR) {
      const x = scaleX(time);
      if (time < from || new Date(time).getHours() % every || x < MARGIN.left + 14 || x > right - 14) continue;
      draw(svg, "text", { x, y: floor + 17, "text-anchor": "middle" }, clock.format(time));
      const near = moments.reduce((best, moment) => Math.abs(moment.time - time) < Math.abs(best.time - time) ? moment : best);
      draw(svg, "text", { x, y: floor + 34, "text-anchor": "middle" }, direction(near.azimuth).replace(/(north|south)?(east|west)?/, (_, a = "", b = "") => (a[0] ?? "").toUpperCase() + (b[0] ?? "").toUpperCase()));
    }

    for (const span of shown.spans.filter(({ state }) => state === "unknown")) {
      const x = scaleX(Math.max(from, span.from));
      const gap = Math.max(2, scaleX(Math.min(to, span.to)) - x);
      draw(svg, "rect", { x, y: MARGIN.top, width: gap, height: floor - MARGIN.top, fill: "url(#sun-no-data)" });
      if (gap > 60) draw(svg, "text", { x: x + gap / 2, y: MARGIN.top - 9, "text-anchor": "middle" }, "No data");
    }

    const skyline = shown.rays.flatMap((ray): [number, number][] => highest(ray).angle === null ? [] : [[ray.time, Math.max(lowest, highest(ray).angle!)]]);
    if (skyline.length > 1) {
      draw(svg, "path", { d: `${path(skyline)}L${scaleX(skyline.at(-1)![0]).toFixed(1)} ${floor}L${scaleX(skyline[0][0]).toFixed(1)} ${floor}Z`, class: "ground" });
      draw(svg, "path", { d: path(skyline), class: "height" });
    }
    for (const span of shown.spans) {
      const ends = [span.from, span.to].map((time): [number, number] => {
        const next = Math.max(1, moments.findIndex((moment) => moment.time >= time));
        const [a, b] = [moments[next - 1], moments[next]];
        return [time, a.sun + (b.sun - a.sun) * Math.min(1, Math.max(0, (time - a.time) / (b.time - a.time)))];
      });
      const inside = moments.filter(({ time }) => time > span.from && time < span.to).map(({ time, sun }): [number, number] => [time, sun]);
      draw(svg, "path", { d: path([ends[0], ...inside, ends[1]]), class: span.state === "sun" ? "sun-in-view" : "sun-hidden" });
    }

    draw(svg, "line", { y1: MARGIN.top, y2: floor, class: "cursor", visibility: "hidden" });
    draw(svg, "circle", { r: 5, class: "cursor-dot", visibility: "hidden" });
    container.replaceChildren(svg);
    showCursor();
  }

  function describe({ time, azimuth, sun, ground, ray }: Moment) {
    const state = shown?.spans.find((span) => time <= span.to)?.state;
    const text = `${clock.format(time)}: sun ${degrees(sun)} high in the ${direction(azimuth)}`;
    if (state === "unknown" || ground === null) return `${text}, no terrain data that way`;
    const { distance } = highest(ray);
    return `${text}, ${state === "sun" ? "in view" : "hidden"}. The ground reaches ${degrees(ground)}, ${length(distance)} away`;
  }

  function showCursor() {
    const moment = selected === undefined ? undefined : moments[selected];
    const line = container.querySelector(".cursor");
    const dot = container.querySelector(".cursor-dot");
    for (const mark of [line, dot]) mark?.setAttribute("visibility", moment ? "visible" : "hidden");
    if (!moment) return;
    const x = String(scaleX(moment.time));
    line?.setAttribute("x1", x);
    line?.setAttribute("x2", x);
    dot?.setAttribute("cx", x);
    dot?.setAttribute("cy", String(scaleY(moment.sun)));
  }

  function select(index: number | undefined) {
    selected = index;
    const moment = index === undefined ? undefined : moments[index];
    readout.textContent = moment ? describe(moment) : "Point at the chart to read a time and see on the map which ground stands highest that way.";
    container.setAttribute("aria-valuemax", String(Math.max(0, moments.length - 1)));
    container.setAttribute("aria-valuenow", String(index ?? 0));
    if (moments.length) container.setAttribute("aria-valuetext", describe(moment ?? moments[0]));
    const seen = moment && moment.ground !== null && place ? pointAt(place, moment.ray.azimuth, highest(moment.ray).distance) : undefined;
    map()?.setRoutePosition(seen);
    showCursor();
  }

  function selectAt(event: PointerEvent) {
    if (!moments.length) return;
    const x = event.clientX - container.getBoundingClientRect().left;
    let nearest = 0;
    moments.forEach(({ time }, index) => {
      if (Math.abs(scaleX(time) - x) < Math.abs(scaleX(moments[nearest].time) - x)) nearest = index;
    });
    select(nearest);
  }

  container.addEventListener("pointermove", selectAt);
  container.addEventListener("pointerdown", selectAt);
  container.addEventListener("pointerleave", (event) => { if (event.pointerType === "mouse") select(undefined); });
  container.addEventListener("keydown", (event) => {
    if (!moments.length) return;
    const last = moments.length - 1;
    const current = selected ?? 0;
    const target = {
      ArrowRight: current + 1, ArrowUp: current + 1, ArrowLeft: current - 1, ArrowDown: current - 1,
      PageUp: current + 12, PageDown: current - 12, Home: 0, End: last,
    }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    select(Math.max(0, Math.min(last, target)));
  });
  new ResizeObserver(renderChart).observe(container);

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void find();
  });
  linkButton.addEventListener("click", () => {
    if (place && form.reportValidity()) void copyLink({ tool: "sun", points: [place], day: dayInput.value }, say);
  });
  dayInput.addEventListener("input", () => {
    closeAnswer();
    findButton.disabled = !place;
    say("");
    drawMap();
  });

  return {
    setPlace(point: Point) {
      onStart();
      setPlace(point);
    },
    /** Shows a place and day from a link, with the answer. */
    openLink(point: Point, day: string) {
      dayInput.value = day;
      setPlace(point);
      map()?.showPlace(point);
      void find();
    },
    /** Draws the current place on the map, after it has loaded or after another tool used it. */
    restore(fit: boolean) {
      drawMap();
      if (fit && shown) map()?.showRoute(60);
      else if (fit && place) map()?.showPlace(place);
      select(undefined);
    },
    mapUnavailable() {
      instructions.textContent = "The map is unavailable in this browser, and this tool needs it to choose the place.";
    },
  };
}
