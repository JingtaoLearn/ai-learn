import { fitCanvasText } from "../format";
import type { Rect } from "./killCam";

export interface Side {
  name: string;
  color: string;
}

export interface KillLine {
  /** Null when no other tank is credited (safe zone, self-kill). */
  killer: Side | null;
  victim: Side;
  tag: string | null;
}

/** What a renderer needs for a kill cam: the world rect in view and the screen overlay. */
export interface ReplayCamera {
  view: Rect;
  weight: number;
  /** The slowed speed the shot plays at. */
  rate: number;
  /** Kills of the shot that have happened by now, oldest first. */
  lines: KillLine[];
}

/** Applies the camera so world coordinates fill the canvas; call inside save/restore. */
export function applyCamera(ctx: CanvasRenderingContext2D, width: number, camera: ReplayCamera | null | undefined): void {
  if (!camera) return;
  const s = width / camera.view.w;
  ctx.scale(s, s);
  ctx.translate(-camera.view.x, -camera.view.y);
}

/** Letterbox height for a camera, in canvas units. */
export function letterbox(height: number, camera: ReplayCamera | null | undefined, ui: number): number {
  return camera ? Math.round(Math.max(height * 0.07, 28 * ui) * camera.weight) : 0;
}

/** Cinematic bars, a KILL CAM badge and who killed whom; `ui` enlarges text on small screens. */
export function drawKillCamOverlay(ctx: CanvasRenderingContext2D, width: number, height: number, camera: ReplayCamera, ui: number): void {
  const bar = letterbox(height, camera, ui);
  if (bar < 2) return;
  ctx.save();
  ctx.fillStyle = "rgba(4, 6, 9, 0.88)";
  ctx.fillRect(0, 0, width, bar);
  ctx.fillRect(0, height - bar, width, bar);
  ctx.globalAlpha = camera.weight;
  ctx.textBaseline = "middle";

  const badge = 11 * ui;
  if (bar >= badge + 6) {
    ctx.fillStyle = "#ff5b4d";
    ctx.beginPath();
    ctx.arc(14 * ui, bar / 2, 4 * ui, 0, Math.PI * 2);
    ctx.fill();
    ctx.font = `800 ${badge}px JetBrains Mono, monospace`;
    ctx.textAlign = "left";
    ctx.fillStyle = "#f6f3eb";
    ctx.fillText(`KILL CAM · ${Number(camera.rate.toFixed(2))}×`, 24 * ui, bar / 2);
  }

  const line = camera.lines[camera.lines.length - 1];
  const size = 14 * ui;
  if (line && bar >= size + 6) {
    const count = camera.lines.length > 1 ? `${camera.lines.length} KILLS · ` : "";
    const parts: Array<{ text: string; color: string }> = [];
    if (count) parts.push({ text: count, color: "#ffd166" });
    if (line.killer) parts.push({ text: line.killer.name, color: line.killer.color }, { text: "  ▸  ", color: "#cfd7df" });
    parts.push({ text: line.victim.name, color: line.victim.color });
    if (line.tag) parts.push({ text: `  ${line.tag}`, color: "#ffd166" });
    ctx.font = `700 ${size}px Inter, sans-serif`;
    const widths = parts.map((p) => ctx.measureText(p.text).width);
    const total = widths.reduce((a, b) => a + b, 0);
    const room = width - 24 * ui;
    const squeeze = Math.min(1, room / Math.max(1, total));
    let x = width / 2 - (total * squeeze) / 2;
    const y = height - bar / 2;
    ctx.textAlign = "left";
    parts.forEach((p, i) => {
      ctx.fillStyle = p.color;
      ctx.fillText(squeeze < 1 ? fitCanvasText(ctx, p.text, widths[i] * squeeze) : p.text, x, y);
      x += widths[i] * squeeze;
    });
  }
  ctx.restore();
}

/** End-of-match banner at the top of the canvas, below any letterbox. */
export function drawResultBanner(
  ctx: CanvasRenderingContext2D, width: number, text: string, color: string, ui: number, top: number
): void {
  ctx.save();
  ctx.font = `700 ${14 * ui}px Inter, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const maxW = width - 48;
  const fitted = fitCanvasText(ctx, text, maxW - 36 * ui);
  const bw = Math.min(maxW, Math.max(Math.min(maxW, 320 * ui), Math.ceil(ctx.measureText(fitted).width) + 38 * ui));
  const bh = 38 * ui;
  const y = top + 14 * ui;
  ctx.fillStyle = "rgba(12, 15, 20, 0.88)";
  ctx.beginPath();
  ctx.roundRect(width / 2 - bw / 2, y, bw, bh, 8 * ui);
  ctx.fill();
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.fillStyle = "#ffffff";
  ctx.fillText(fitted, width / 2, y + bh / 2);
  ctx.restore();
}

/**
 * Sizes the canvas backing store and returns a context drawing in world units, plus the overlay text scale.
 * `fill` canvases fill their box (fullscreen panes) and get a backing store at their shown size, so they stay sharp.
 */
export function prepareCanvas(
  canvas: HTMLCanvasElement, worldW: number, worldH: number, fill: boolean
): { ctx: CanvasRenderingContext2D; ui: number } | null {
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const fit = fill && canvas.clientWidth > 0 && canvas.clientHeight > 0
    ? Math.min(canvas.clientWidth / worldW, canvas.clientHeight / worldH)
    : 0;
  const scale = fit > 0 ? Math.min(fit * dpr, 2560 / worldW) : dpr;
  const w = Math.round(worldW * scale);
  const h = Math.round(worldH * scale);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  const shown = fit > 0 ? fit * worldW : canvas.clientWidth;
  return { ctx, ui: shown > 0 ? Math.min(2.6, Math.max(1, worldW / shown)) : 1 };
}
