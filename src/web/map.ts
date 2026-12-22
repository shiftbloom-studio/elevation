import { LngLatBounds, Map, Marker, NavigationControl, ScaleControl, setWorkerUrl } from "maplibre-gl";
import type { GeoJSONSource } from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "maplibre-gl/dist/maplibre-gl.css";

export type Point = { latitude: number; longitude: number };

const MAP_STYLE = "https://tiles.openfreemap.org/styles/liberty";
const WEB_MERCATOR_LIMIT = 85.05112878;
const AUSTRIA_BOUNDS = [[9.52, 46.35], [17.21, 49.03]] as const;
// Approximate WGS 84 extent of the 9 × 9 source blocks around Vienna used for the sample.
const VIENNA_SAMPLE_BOUNDS = [[16.3564, 48.1966], [16.3900, 48.2192]] as const;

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
  const positionElement = document.createElement("div");
  positionElement.className = "route-position";
  positionElement.setAttribute("aria-hidden", "true");
  const position = new Marker({ element: positionElement });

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
    drawRoute();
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
    setRouteMode(active: boolean) {
      if (active) {
        // Two quick clicks set two points and must not zoom.
        map.doubleClickZoom.disable();
        describeCanvas("add the map centre to the route", "route-help");
      } else {
        map.doubleClickZoom.enable();
        describeCanvas("look up the map centre", "map-help");
      }
    },
    setRoute(lines: Point[][], showCorners: boolean) {
      route = lines.map((line) => {
        // Longitudes run on past 180° so that a line crosses the date line the short way.
        let previous = line[0]?.longitude ?? 0;
        return line.map(({ latitude, longitude }) => {
          previous = longitude + Math.round((previous - longitude) / 360) * 360;
          return [previous, latitude];
        });
      });
      routeCorners = showCorners ? route.flat() : [];
      drawRoute();
    },
    showRoute() {
      const bounds = new LngLatBounds();
      for (const line of route) for (const point of line) bounds.extend(point);
      if (!bounds.isEmpty()) map.fitBounds(bounds, { padding: 48, maxZoom: 16, duration: 0 });
    },
    setRoutePosition(point: Point | undefined) {
      if (point) position.setLngLat([point.longitude, point.latitude]).addTo(map);
      else position.remove();
    },
  };
}
