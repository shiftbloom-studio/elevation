import { LngLatBounds, Map, Marker, NavigationControl, ScaleControl, setWorkerUrl } from "maplibre-gl";
import type { GeoJSONSource } from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "maplibre-gl/dist/maplibre-gl.css";
import { continuousLongitudes } from "./route";

export type Point = { latitude: number; longitude: number };

const MAP_STYLE = "https://tiles.openfreemap.org/styles/liberty";
const WEB_MERCATOR_LIMIT = 85.05112878;
const AUSTRIA_BOUNDS = [[9.52, 46.35], [17.21, 49.03]] as const;
// Approximate WGS 84 extent of the 9 × 9 source blocks around Vienna used for the sample.
const VIENNA_SAMPLE_BOUNDS = [[16.3564, 48.1966], [16.3900, 48.2192]] as const;

export type MapMode = "point" | "route" | "sight" | "sun";

export function createMap(
  container: HTMLElement,
  onSelect: (point: Point) => void,
  onStatus: (message: string) => void,
) {
  setWorkerUrl(workerUrl);

  const map = new Map({
    container,
    style: MAP_STYLE,
    bounds: [[...AUSTRIA_BOUNDS[0]], [...AUSTRIA_BOUNDS[1]]],
    fitBoundsOptions: { padding: 48 },
    maxZoom: 19,
    renderWorldCopies: false,
    cooperativeGestures: true,
    dragRotate: false,
    pitchWithRotate: false,
    touchPitch: false,
  });

  map.addControl(new NavigationControl({ showCompass: false }), "top-right");
  map.addControl(new ScaleControl({ unit: "metric" }), "bottom-left");

  const markerElement = document.createElement("div");
  markerElement.className = "location-marker";
  markerElement.setAttribute("aria-hidden", "true");
  const markerReading = document.createElement("span");
  markerReading.className = "location-marker-reading";
  markerReading.hidden = true;
  markerElement.append(markerReading);
  const marker = new Marker({ element: markerElement, anchor: "bottom" });
  const canvas = map.getCanvas();
  const describeCanvas = (enter: string, help: string) => {
    canvas.setAttribute("aria-label", `Elevation map. Use the arrow keys to pan and Enter to ${enter}.`);
    canvas.setAttribute("aria-describedby", help);
  };
  describeCanvas("look up the map centre", "map-help");

  let route: [number, number][][] = [];
  let routeCorners: [number, number][] = [];
  let mode: MapMode = "point";
  let sightMarks: Marker[] = [];
  let position: [number, number] | undefined;

  // A layer and not a Marker, because a Marker wraps longitudes past 180° away from the drawn route.
  function drawPosition() {
    void map.getSource<GeoJSONSource>("route-position")?.setData({
      type: "FeatureCollection",
      features: position && mode !== "point" ? [{ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: position } }] : [],
    });
  }

  function drawRoute() {
    void map.getSource<GeoJSONSource>("route")?.setData({
      type: "FeatureCollection",
      features: [
        { type: "Feature", properties: {}, geometry: { type: "MultiLineString", coordinates: route.filter((line) => line.length > 1) } },
        { type: "Feature", properties: { corner: true }, geometry: { type: "MultiPoint", coordinates: routeCorners } },
      ],
    });
  }

  map.once("style.load", () => {
    map.addSource("route", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    const layout = { "line-join": "round", "line-cap": "round" } as const;
    map.addLayer({ id: "route-edge", type: "line", source: "route", layout, paint: { "line-color": "#ffffff", "line-width": 7 } });
    map.addLayer({ id: "route-line", type: "line", source: "route", layout, paint: { "line-color": "#c81040", "line-width": 3.5 } });
    map.addLayer({
      id: "route-corners", type: "circle", source: "route", filter: ["has", "corner"],
      paint: { "circle-radius": 5, "circle-color": "#ffffff", "circle-stroke-color": "#c81040", "circle-stroke-width": 2.5 },
    });
    map.addSource("route-position", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    map.addLayer({
      id: "route-position", type: "circle", source: "route-position",
      paint: { "circle-radius": 5.5, "circle-color": "#1a1216", "circle-stroke-color": "#ffffff", "circle-stroke-width": 3 },
    });
    drawRoute();
    drawPosition();
  });

  const timer = window.setTimeout(() => {
    onStatus("The basemap is taking longer to load. You can enter coordinates instead.");
  }, 8_000);

  map.once("load", () => {
    window.clearTimeout(timer);
    onStatus("");
  });

  map.on("click", ({ lngLat }) => {
    onSelect({ latitude: lngLat.lat, longitude: lngLat.wrap().lng });
  });

  canvas.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      const { lat, lng } = map.getCenter().wrap();
      onSelect({ latitude: lat, longitude: lng });
    }
  });

  return {
    showWorldwide() {
      map.fitBounds([[-179, -67], [179, 80]], { padding: 18, duration: 0 });
    },
    showViennaSample() {
      map.fitBounds([[...VIENNA_SAMPLE_BOUNDS[0]], [...VIENNA_SAMPLE_BOUNDS[1]]], { padding: 38, duration: 0 });
    },
    setReading(reading: string) {
      markerReading.textContent = reading;
      markerReading.hidden = reading === "";
    },
    setPoint({ latitude, longitude }: Point, reveal: boolean) {
      if (Math.abs(latitude) > WEB_MERCATOR_LIMIT) {
        marker.remove();
        return;
      }

      marker.setLngLat([longitude, latitude]).addTo(map);
      if (reveal && !map.getBounds().contains([longitude, latitude])) {
        map.easeTo({ center: [longitude, latitude] });
      }
    },
    setMode(next: MapMode) {
      mode = next;
      drawPosition();
      if (mode !== "point") {
        // Two quick clicks set two points and must not zoom.
        map.doubleClickZoom.disable();
        if (mode === "route") describeCanvas("add the map centre to the route", "route-help");
        else if (mode === "sight") describeCanvas("set a point at the map centre", "sight-help");
        else describeCanvas("choose the map centre", "sun-help");
      } else {
        map.doubleClickZoom.enable();
        describeCanvas("look up the map centre", "map-help");
      }
    },
    setRoute(lines: Point[][], showCorners: boolean) {
      const longitudes = continuousLongitudes(lines.flat());
      let index = 0;
      route = lines.map((line) => line.map(({ latitude }) => [longitudes[index++], latitude]));
      // Without world copies the map ends at the date line and would cut the route off there.
      map.setRenderWorldCopies(longitudes.some((longitude) => Math.abs(longitude) > 180));
      routeCorners = showCorners ? route.flat() : [];
      drawRoute();
    },
    setSightMarks(marks: { point: Point; label: string; blocked: boolean }[]) {
      for (const mark of sightMarks) mark.remove();
      sightMarks = marks.map(({ point, label, blocked }) => {
        const markElement = document.createElement("div");
        markElement.className = blocked ? "sight-mark sight-mark-blocked" : "sight-mark";
        markElement.textContent = label;
        return new Marker({ element: markElement, anchor: blocked ? "bottom" : "center", offset: blocked ? [0, -8] : [0, 0] })
          .setLngLat([point.longitude, point.latitude]).addTo(map);
      });
    },
    showPlace({ latitude, longitude }: Point) {
      map.jumpTo({ center: [longitude, latitude], zoom: 11 });
    },
    showRoute(sides = 48) {
      const bounds = new LngLatBounds();
      for (const line of route) for (const point of line) bounds.extend(point);
      if (!bounds.isEmpty()) map.fitBounds(bounds, { padding: { top: 48, bottom: 48, left: sides, right: sides }, maxZoom: 16, duration: 0 });
    },
    /** Takes the longitude as drawn, which can lie past 180°. */
    setRoutePosition(point: Point | undefined) {
      position = point && [point.longitude, point.latitude];
      drawPosition();
    },
  };
}
