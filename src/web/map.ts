import { Map, Marker, NavigationControl, ScaleControl, setWorkerUrl } from "maplibre-gl";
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
  canvas.setAttribute("aria-label", "Elevation map. Use the arrow keys to pan and Enter to look up the map centre.");
  canvas.setAttribute("aria-describedby", "map-help");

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
  };
}
