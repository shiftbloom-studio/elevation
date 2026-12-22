import { createHeightChart, element, fillFacts, fillNotes, fillSources, length, metres } from "./chart";
import type { SourceNames } from "./chart";
import { lookUpHeights } from "./heights";
import { copyLink } from "./link";
import type { Point, createMap } from "./map";
import { EARTH_RADIUS, RouteError, splitRuns } from "./route";
import type { ProfilePoint, RoutePoint, Run } from "./route";
import { REFRACTION, checkSight, curveRise, sampleSight } from "./sight";

/** Closer than this, the errors of the terrain data decide the answer. */
const CLOSE_CALL = 2;
export const SURFACE_SOURCES = new Set(["glo30", "dkgreenland"]);

type Options = {
  map: () => ReturnType<typeof createMap> | undefined;
  onStart: () => void;
  names: SourceNames;
};

export function initializeSight({ map, onStart, names }: Options) {
  const instructions = element("sight-help");
  const form = element<HTMLFormElement>("sight-form");
  const heightA = element<HTMLInputElement>("sight-height-a");
  const heightB = element<HTMLInputElement>("sight-height-b");
  const checkButton = element<HTMLButtonElement>("sight-check");
  const clearButton = element<HTMLButtonElement>("sight-clear");
  const linkButton = element<HTMLButtonElement>("sight-link");
  const status = element("sight-status");
  const panel = element("sight");
  const title = element("sight-title");
  const answer = element("sight-answer");
  const facts = element("sight-facts");
  const notes = element("sight-notes");
  const figure = element("sight-figure");
  const key = element("sight-key");
  const sources = element<HTMLTableSectionElement>("sight-sources");
  const chart = createHeightChart(element("sight-chart"), element("sight-readout"), names, (position) => map()?.setRoutePosition(position));

  let ends: Point[] = [];
  let samples: RoutePoint[] = [];
  let request: AbortController | undefined;
  let ground: { points: ProfilePoint[]; runs: Run[] } | undefined;
  let blocked: Point | undefined;

  function say(message: string, error = false) {
    status.textContent = message;
    status.dataset.state = error ? "error" : "";
  }

  function closeAnswer() {
    request?.abort();
    request = undefined;
    ground = undefined;
    blocked = undefined;
    panel.hidden = true;
    chart.clear();
  }

  function drawMarks() {
    const marks = ends.map((point, index) => ({ point, label: index === 0 ? "A" : "B", blocked: false }));
    if (blocked) marks.push({ point: blocked, label: "Blocked here", blocked: true });
    map()?.setSightMarks(marks);
  }

  function drawSight() {
    checkButton.disabled = samples.length === 0;
    clearButton.disabled = ends.length === 0;
    linkButton.disabled = samples.length === 0;
    map()?.setRoute(samples.length ? [samples] : [], false);
    drawMarks();
  }

  function setEnds(next: Point[]) {
    closeAnswer();
    ends = next;
    samples = [];
    say(ends.length === 1 ? "A is set. Click the second point." : "");
    if (ends.length === 2) {
      try {
        samples = sampleSight(ends[0], ends[1]);
        say(`A and B are ${length(samples.at(-1)!.distance)} apart.`);
      } catch (error) {
        if (!(error instanceof RouteError)) throw error;
        say(error.message, true);
      }
    }
    drawSight();
  }

  function addPoint(point: Point) {
    onStart();
    setEnds(ends.length === 1 ? [ends[0], point] : [point]);
  }

  async function check() {
    if (!samples.length) return;
    if (ground) {
      showAnswer(true);
      return;
    }
    closeAnswer();
    drawMarks();
    const controller = new AbortController();
    request = controller;
    checkButton.disabled = true;
    try {
      const points = await lookUpHeights(samples, controller.signal, say);
      if (request !== controller) return;
      ground = { points, runs: splitRuns(points) };
      showAnswer(true);
    } catch (error) {
      if (request !== controller) return;
      say(error instanceof RouteError ? error.message : "Could not look up the ground between A and B. Try again in a moment.", true);
      controller.abort();
    } finally {
      if (request === controller) {
        request = undefined;
        checkButton.disabled = false;
      }
    }
  }

  function noAnswer(points: ProfilePoint[], runs: Run[]) {
    const gap = runs.find(({ system }) => system === null);
    if (runs.length === 1) return "There is no terrain data between A and B.";
    if (gap) return `There is no terrain data at ${length(points[gap.from].distance)} from A, so whatever stands there is unknown.`;
    return `The height system changes at ${length(points[runs[1].from].distance)} from A. Heights on the two sides cannot be compared exactly, so there is no single line to check.`;
  }

  function showAnswer(scroll: boolean) {
    if (!ground) return;
    blocked = undefined;
    // The fields stay editable while the ground is loading. Without two valid heights there is no answer.
    if (!form.checkValidity()) {
      panel.hidden = true;
      drawMarks();
      say("Enter a height from 0 to 1,000 m for A and B.", true);
      return;
    }
    say("");
    const { points, runs } = ground;
    const above = [heightA.valueAsNumber, heightB.valueAsNumber];
    const sight = checkSight(points, runs, above[0], above[1]);
    const total = points.at(-1)!.distance;

    if (sight) {
      const place = `${length(points[sight.tightest].distance)} from A`;
      const amount = metres(Math.abs(sight.clearance));
      title.textContent = sight.clear ? "The ground leaves the view open" : "The ground blocks the view";
      answer.textContent = sight.clear
        ? `It comes closest ${place}, ${amount} below the sight line.`
        : `It stands ${amount} above the sight line ${place}.`;
      if (Math.abs(sight.clearance) < CLOSE_CALL) answer.textContent += " That is close: small errors in the terrain data can turn the answer around.";
      if (!sight.clear) blocked = points[sight.tightest];
    } else {
      title.textContent = "No answer for this line";
      answer.textContent = noAnswer(points, runs);
    }
    drawMarks();

    const end = (index: number) => {
      const { height } = points.at(index)!;
      return height ? metres(height.elevation) : "No data";
    };
    fillFacts(facts, [["Distance", length(total)], ["Ground at A", end(0)], ["Ground at B", end(-1)]]);

    const dataset = points.some(({ height }) => height && (SURFACE_SOURCES.has(height.dataset) || SURFACE_SOURCES.has(height.sourceId ?? "")));
    fillNotes(notes, [
      "Bare-ground models leave out trees and buildings. They can block a view that is open here.",
      ...dataset ? ["Part of this line uses a surface model. Its coarse cells can already hold trees and roofs, also right at A or B."] : [],
      `The ground is read every ${length(total / (points.length - 1))}. A narrow ridge between two of these points can be missed.`,
      ...sight ? [`The line allows for the curve of the Earth and for air bending light. At distances a and b from the two ends it drops by a × b × (1 − ${REFRACTION}) ÷ (2 × ${(EARTH_RADIUS / 1_000).toLocaleString("en-GB", { maximumFractionDigits: 0 })} km), which is ${metres(curveRise(total / 2, total / 2))} halfway. ${REFRACTION} stands for average air. Heat over the ground or cold air can change it.`] : [],
    ]);

    fillSources(sources, points, runs, names);
    key.hidden = !sight;
    figure.hidden = points.every(({ height }) => height === null);
    panel.hidden = false;
    if (!figure.hidden) {
      chart.show({
        points, runs, sight: sight?.line,
        mark: sight && !sight.clear ? { index: sight.tightest, label: "Blocked here" } : undefined,
      });
    }
    if (scroll) panel.scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void check();
  });
  form.addEventListener("input", () => {
    // The ground is already known, so new heights need no new lookup.
    showAnswer(false);
  });
  clearButton.addEventListener("click", () => {
    onStart();
    setEnds([]);
  });
  linkButton.addEventListener("click", () => {
    if (form.reportValidity()) void copyLink({ tool: "sight", points: ends, heights: [heightA.valueAsNumber, heightB.valueAsNumber] }, say);
  });

  return {
    addPoint,
    /** Shows a sight line from a link, with its answer. */
    openLink(points: Point[], heights: [number, number]) {
      [heightA.valueAsNumber, heightB.valueAsNumber] = heights;
      setEnds(points);
      map()?.showRoute();
      void check();
    },
    /** Draws the current line on the map, after it has loaded or after another tool used it. */
    restore(fit: boolean) {
      drawSight();
      if (fit) map()?.showRoute();
      chart.select(undefined);
    },
    mapUnavailable() {
      instructions.textContent = "The map is unavailable in this browser, and this tool needs it to set the two points.";
    },
  };
}
