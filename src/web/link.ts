import type { Point } from "./map";

/** Keeps the address short enough for every browser and messenger. */
export const MAX_LINK_POINTS = 150;

export type Link =
  | { tool: "route"; points: Point[] }
  | { tool: "sight"; points: Point[]; heights: [number, number] }
  | { tool: "sun"; points: Point[]; day: string };

/** Everything stays behind the # sign, which a browser never sends to a server. */
export function writeLink(link: Link) {
  const points = link.points.map(({ latitude, longitude }) => `${Number(latitude.toFixed(6))},${Number(longitude.toFixed(6))}`).join(";");
  const extra = link.tool === "sight" ? `&heights=${link.heights.join(",")}` : link.tool === "sun" ? `&day=${link.day}` : "";
  return `#${link.tool}=${points}${extra}`;
}

export function isLink(hash: string) {
  return /^#(route|sight|sun)=/.test(hash);
}

function readNumbers(text: string | null) {
  const parts = text?.split(",") ?? [];
  return parts.length === 2 && parts.every((part) => /^-?\d+(\.\d+)?$/.test(part)) ? parts.map(Number) : undefined;
}

/** Nothing when any part of the link is broken, so that no half-read route is shown. */
export function readLink(hash: string): Link | undefined {
  if (!isLink(hash)) return undefined;
  const fields = new URLSearchParams(hash.slice(1));
  const tool = hash.slice(1, hash.indexOf("=")) as Link["tool"];
  const places = (fields.get(tool) ?? "").split(";");
  const count = places.length;
  if (count > MAX_LINK_POINTS) return undefined;
  const points: Point[] = [];
  for (const place of places) {
    const [latitude, longitude] = readNumbers(place) ?? [NaN, NaN];
    if (!(Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180)) return undefined;
    points.push({ latitude, longitude });
  }

  if (tool === "route") return count >= 2 ? { tool, points } : undefined;
  if (tool === "sight") {
    const heights = readNumbers(fields.get("heights"));
    return count === 2 && heights?.every((height) => height >= 0 && height <= 1_000)
      ? { tool, points, heights: [heights[0], heights[1]] } : undefined;
  }
  const day = fields.get("day") ?? "";
  const time = /^(19[5-9]\d|20\d\d)-\d\d-\d\d$/.test(day) ? Date.parse(day) : NaN;
  // Also refuses days such as 30 February.
  const real = !Number.isNaN(time) && new Date(time).toISOString().startsWith(day);
  return count === 1 && real ? { tool, points, day } : undefined;
}

/** Copies the link and says so, or shows it when the browser does not allow copying. */
export async function copyLink(link: Link, say: (message: string) => void) {
  const address = `${location.origin}${location.pathname}${writeLink(link)}`;
  const holds = link.tool === "route" ? "this route" : link.tool === "sight" ? "both points and heights" : "this place and day";
  try {
    await navigator.clipboard.writeText(address);
    say(`Link copied. Whoever has it can see ${holds}.`);
  } catch {
    say(`Copying is not allowed here. This is the link: ${address}`);
  }
}
