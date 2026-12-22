import { createHeightChart, element, fillFacts, fillNotes, fillSources, length, metres } from "./chart";
import type { SourceNames } from "./chart";
import { lookUpHeights } from "./heights";
import { MAX_LINK_POINTS, copyLink } from "./link";
import type { Point, createMap } from "./map";
import { MAX_SAMPLES, RouteError, profileCsv, readGpx, sampleRoute, splitRuns, summarize } from "./route";
import type { ProfilePoint, Run } from "./route";

const MAX_FILE_BYTES = 25_000_000;

type Options = {
  map: () => ReturnType<typeof createMap> | undefined;
  onStart: () => void;
  names: SourceNames;
};

export function initializeProfile({ map, onStart, names }: Options) {
  const instructions = element("route-help");
  const showButton = element<HTMLButtonElement>("route-show");
  const undoButton = element<HTMLButtonElement>("route-undo");
  const clearButton = element<HTMLButtonElement>("route-clear");
  const linkButton = element<HTMLButtonElement>("route-link");
  const fileInput = element<HTMLInputElement>("route-file");
  const status = element("route-status");
  const panel = element("profile");
  const title = element("profile-title");
  const facts = element("profile-facts");
  const notes = element("profile-notes");
  const sources = element<HTMLTableSectionElement>("profile-sources");
  const chart = createHeightChart(element("profile-chart"), element("profile-readout"), names, (position) => map()?.setRoutePosition(position));

  let lines: Point[][] = [];
  let fileName: string | undefined;
  let request: AbortController | undefined;
  let profile: { points: ProfilePoint[]; runs: Run[] } | undefined;
  /** Changes with every new route or file, so that a file still being read cannot replace a newer one. */
  let routeVersion = 0;

  function say(message: string, error = false) {
    status.textContent = message;
    status.dataset.state = error ? "error" : "";
  }

  function closeProfile() {
    request?.abort();
    request = undefined;
    profile = undefined;
    panel.hidden = true;
    chart.clear();
  }

  function showRoute() {
    const points = lines[0]?.length ?? 0;
    showButton.disabled = fileName === undefined && points < 2;
    undoButton.disabled = fileName !== undefined || points === 0;
    clearButton.disabled = points === 0;
    linkButton.disabled = fileName === undefined && points < 2;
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

  async function showProfile() {
    closeProfile();
    const controller = new AbortController();
    request = controller;
    showButton.disabled = true;
    try {
      const points = await lookUpHeights(sampleRoute(lines), controller.signal, say);
      if (request !== controller) return;
      if (points.every(({ height }) => height === null)) {
        say("No terrain data is available along this route.", true);
        return;
      }
      profile = { points, runs: splitRuns(points) };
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

  function renderProfile() {
    if (!profile) return;
    const { points, runs } = profile;
    const { distance, climb, descent, lowest, highest } = summarize(points, runs);
    title.textContent = fileName ?? "Height profile";
    fillFacts(facts, [
      ["Distance", length(distance)], ["Climb", metres(climb)], ["Descent", metres(descent)],
      ["Lowest", metres(lowest)], ["Highest", metres(highest)],
    ]);

    const pairs = runs.slice(1).map((run, index) => [runs[index], run]);
    const steps = pairs.filter(([a, b]) => a.part === b.part && a.system !== null && b.system !== null).length;
    const gaps = runs.filter(({ system }) => system === null).length;
    const parts = points.at(-1)!.part + 1;
    const texts = [`${points.length} points, about ${length(distance / (points.length - parts))} apart. Climb and descent add up the changes from point to point, so shorter bumps are missing.`];
    if (steps) texts.push(`The height system changes ${steps === 1 ? "once" : `${steps} times`} on this route. The line stops there, and the step does not count as climb or descent.`);
    if (gaps) texts.push(`${gaps === 1 ? "One stretch has" : `${gaps} stretches have`} no terrain data. Climb and descent leave ${gaps === 1 ? "it" : "them"} out.`);
    if (parts > 1) texts.push(`The track has ${parts} separate parts. The way between them is not measured.`);
    fillNotes(notes, texts);
    fillSources(sources, points, runs, names);
    panel.hidden = false;
    chart.show({ points, runs });
    panel.scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }

  showButton.addEventListener("click", () => void showProfile());
  undoButton.addEventListener("click", () => {
    onStart();
    const points = (lines[0] ?? []).slice(0, -1);
    setRoute(points.length ? [points] : []);
    say(points.length ? `${points.length} ${points.length === 1 ? "point" : "points"} on the map.` : "");
  });
  linkButton.addEventListener("click", () => {
    if (fileName !== undefined) say("A link can only hold a route you drew on the map. Your GPX file stays in this browser.");
    else if (lines[0].length > MAX_LINK_POINTS) say(`A link can hold up to ${MAX_LINK_POINTS} points. This route has ${lines[0].length}.`, true);
    else void copyLink({ tool: "route", points: lines[0] }, say);
  });
  clearButton.addEventListener("click", () => {
    onStart();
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
    /** Shows a route from a link, with its profile. */
    openLink(points: Point[]) {
      setRoute([points]);
      map()?.showRoute();
      void showProfile();
    },
    /** Draws the current route on the map, after it has loaded or after another tool used it. */
    restore(fit: boolean) {
      showRoute();
      chart.select(undefined);
      if (fit && lines.length) map()?.showRoute();
    },
    mapUnavailable() {
      instructions.textContent = "The map is unavailable in this browser. You can still open a GPX file.";
    },
  };
}
