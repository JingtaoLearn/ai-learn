import type { MatchReplay } from "../../../src/shared/types";
import { fitCanvasText, shortStrategyName } from "../format";
import { applyCamera, drawKillCamOverlay, drawResultBanner, letterbox, type ReplayCamera } from "../replay/overlay";
import { classicResult } from "../replay/result";
import { shellsBetween } from "../replay/shellPath";
import { drawTank, drawThinking, drawWreck } from "../replay/tankSprite";

export interface ClassicRenderOptions {
  showTrails: boolean;
  camera?: ReplayCamera | null;
  /** Text scale for screen overlays; above 1 on small screens. */
  ui?: number;
  /** Whether a seat coasts in the step being drawn, its decision still computing. */
  coasting?: (seat: number) => boolean;
  /** Frame index each disqualified tank dropped out in. */
  dqTanks?: ReadonlyMap<number, number>;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpAngle(a: number, b: number, t: number): number {
  let diff = b - a;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  return a + diff * t;
}

function seeded01(n: number): number {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
  return x - Math.floor(x);
}

function shadeColor(hex: string, factor: number): string {
  const m = hex.match(/^#([0-9a-f]{6})$/i);
  if (!m) return hex;
  const num = parseInt(m[1], 16);
  const r = Math.max(0, Math.min(255, Math.round(((num >> 16) & 0xff) * factor)));
  const g = Math.max(0, Math.min(255, Math.round(((num >> 8) & 0xff) * factor)));
  const b = Math.max(0, Math.min(255, Math.round((num & 0xff) * factor)));
  return `rgb(${r}, ${g}, ${b})`;
}

/** Short label for a fault: a decision over the CPU cap is a timeout. */
export function faultLabel(reason: string): string {
  return /timed out/i.test(reason) ? "TIMEOUT" : "FAULT";
}

/**
 * Interpolated Classic Ricochet frame at `time` (frame index, may run past the last frame so end effects finish).
 * Shared by the inline replay and the fullscreen view.
 */
export function renderClassicFrame(
  ctx: CanvasRenderingContext2D,
  replay: MatchReplay,
  time: number,
  options: ClassicRenderOptions
): void {
  const frames = replay.frames;
  if (!frames || frames.length === 0) return;

  const last = frames.length - 1;
  const clamped = Math.max(0, Math.min(time, last));
  const fx = Math.max(0, time);
  const idx0 = Math.floor(clamped);
  const idx1 = Math.min(last, idx0 + 1);
  const alpha = clamped - idx0;

  const f0 = frames[idx0];
  const f1 = frames[idx1];
  const { width, height, walls } = replay.arena;
  const rules = replay.rules;
  const ui = options.ui ?? 1;

  ctx.save();
  applyCamera(ctx, width, options.camera);

  // 1. Plain arena floor; walls are the only map features in Classic.
  const bgGrad = ctx.createRadialGradient(width * 0.5, height * 0.5, width * 0.12, width * 0.5, height * 0.5, width * 0.72);
  bgGrad.addColorStop(0, "#232a27");
  bgGrad.addColorStop(1, "#161b1d");
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, width, height);

  // 2. Fading tread marks (last 22 frames)
  const treadStart = Math.max(0, idx0 - 22);
  for (let fi = treadStart; fi < idx0; fi++) {
    const tf = frames[fi];
    const tfNext = frames[fi + 1];
    if (!tf || !tfNext) continue;
    const fade = ((fi - treadStart) / 22) * 0.24;
    ctx.strokeStyle = `rgba(10, 12, 12, ${fade.toFixed(3)})`;
    ctx.lineWidth = 3.2;
    for (let ti = 0; ti < tf.tanks.length; ti++) {
      const a = tf.tanks[ti];
      const b = tfNext.tanks[ti];
      if (!a || !b || !a.alive || !b.alive) continue;
      if (Math.hypot(b.x - a.x, b.y - a.y) < 0.8) continue;
      const nx = -Math.sin(a.angle) * rules.tankRadius * 0.54;
      const ny = Math.cos(a.angle) * rules.tankRadius * 0.54;
      ctx.beginPath();
      ctx.moveTo(a.x + nx, a.y + ny);
      ctx.lineTo(b.x + nx, b.y + ny);
      ctx.moveTo(a.x - nx, a.y - ny);
      ctx.lineTo(b.x - nx, b.y - ny);
      ctx.stroke();
    }
  }

  // 3. Shrinking safe zone (frames carry it from shrinkStartTick on)
  if (f0.safeZone) {
    const n = f1.safeZone ?? f0.safeZone;
    const z = {
      minX: lerp(f0.safeZone.minX, n.minX, alpha),
      minY: lerp(f0.safeZone.minY, n.minY, alpha),
      maxX: lerp(f0.safeZone.maxX, n.maxX, alpha),
      maxY: lerp(f0.safeZone.maxY, n.maxY, alpha)
    };
    ctx.save();
    ctx.fillStyle = "rgba(185, 28, 28, 0.22)";
    ctx.fillRect(0, 0, width, z.minY);
    ctx.fillRect(0, z.maxY, width, height - z.maxY);
    ctx.fillRect(0, z.minY, z.minX, z.maxY - z.minY);
    ctx.fillRect(z.maxX, z.minY, width - z.maxX, z.maxY - z.minY);
    ctx.strokeStyle = "rgba(239, 68, 68, 0.85)";
    ctx.lineWidth = 2;
    ctx.setLineDash([8, 6]);
    ctx.strokeRect(z.minX, z.minY, z.maxX - z.minX, z.maxY - z.minY);
    ctx.restore();
  }

  // 4. Beveled steel walls (shadow + steel core + highlight)
  ctx.lineCap = "round";
  ctx.strokeStyle = "rgba(0, 0, 0, 0.55)";
  ctx.lineWidth = rules.wallThickness + 4;
  ctx.beginPath();
  for (const w of walls) {
    ctx.moveTo(w.x1 + 2.5, w.y1 + 3);
    ctx.lineTo(w.x2 + 2.5, w.y2 + 3);
  }
  ctx.stroke();

  ctx.strokeStyle = "#5b646f";
  ctx.lineWidth = rules.wallThickness + 1.5;
  ctx.beginPath();
  for (const w of walls) {
    ctx.moveTo(w.x1, w.y1);
    ctx.lineTo(w.x2, w.y2);
  }
  ctx.stroke();

  ctx.strokeStyle = "#cfd7df";
  ctx.lineWidth = Math.max(2, rules.wallThickness - 2.4);
  ctx.beginPath();
  for (const w of walls) {
    ctx.moveTo(w.x1 - 0.6, w.y1 - 0.6);
    ctx.lineTo(w.x2 - 0.6, w.y2 - 0.6);
  }
  ctx.stroke();

  // 5. Shells between frames, stopped where they ended, and tapered tracer trails
  const liveTanks = f0.tanks.filter((t) => t.alive);
  const shells = shellsBetween(f0.shells, f1.shells, alpha, rules.dt, walls, liveTanks, rules.tankRadius + rules.shellRadius);

  if (options.showTrails) {
    const trailStart = Math.max(0, idx0 - 10);
    const trailMap = new Map<number, Array<{ x: number; y: number }>>();
    for (let fi = trailStart; fi <= idx0; fi++) {
      for (const s of frames[fi]?.shells || []) {
        if (!trailMap.has(s.id)) trailMap.set(s.id, []);
        trailMap.get(s.id)!.push({ x: s.x, y: s.y });
      }
    }
    for (const s of shells) {
      const pts = trailMap.get(s.id);
      if (!pts || pts.length < 1) continue;
      const allPts = [...pts, { x: s.x, y: s.y }];
      ctx.strokeStyle = replay.participants[s.ownerId]?.color || "#f5c15c";
      for (let i = 1; i < allPts.length; i++) {
        const frac = i / allPts.length;
        ctx.globalAlpha = frac * 0.65;
        ctx.lineWidth = 1.2 + frac * 2.6;
        ctx.beginPath();
        ctx.moveTo(allPts[i - 1].x, allPts[i - 1].y);
        ctx.lineTo(allPts[i].x, allPts[i].y);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }
  }

  // Recent firing per tank for recoil & muzzle flash
  const recentFireAge = new Map<number, number>();
  for (let fi = Math.max(0, idx0 - 4); fi <= idx0; fi++) {
    for (const ev of frames[fi]?.events || []) {
      if (ev.type !== "fire") continue;
      const age = fx - fi;
      const prev = recentFireAge.get(ev.tankId);
      if (prev === undefined || age < prev) recentFireAge.set(ev.tankId, age);
    }
  }

  // 6. Tanks, drawn inside the engine's hit circle
  for (let ti = 0; ti < f0.tanks.length; ti++) {
    const t0 = f0.tanks[ti];
    const t1 = f1.tanks[ti] || t0;
    const x = lerp(t0.x, t1.x, alpha);
    const y = lerp(t0.y, t1.y, alpha);
    const angle = lerpAngle(t0.angle, t1.angle, alpha);
    const r = rules.tankRadius;

    if (!t0.alive) {
      drawWreck(ctx, x, y, angle, r, options.dqTanks?.has(t0.id) ?? false);
      continue;
    }

    const part = replay.participants[t0.id];
    const baseColor = part?.color || "#c96442";
    const moving = Math.hypot(t1.x - t0.x, t1.y - t0.y) > 0.2;
    drawTank(ctx, {
      x, y, hull: angle, turret: angle, r,
      treadPhase: moving ? (clamped * 2.5) % 5 : 0,
      fireAge: recentFireAge.get(t0.id) ?? null,
      frontPlate: false
    }, { light: shadeColor(baseColor, 1.18), dark: shadeColor(baseColor, 0.72), turret: shadeColor(baseColor, 1.32) });

    // Name tag (pill + auto-fitted short name so long names never collide)
    const displayTag = shortStrategyName(part?.name || `Tank ${t0.id}`, 18);
    ctx.font = "700 10.5px Inter, sans-serif";
    ctx.textAlign = "center";
    const tagW = Math.min(130, ctx.measureText(displayTag).width + 10);
    ctx.fillStyle = "rgba(12, 15, 20, 0.72)";
    ctx.beginPath();
    ctx.roundRect(x - tagW / 2, y - r - 20, tagW, 14, 4);
    ctx.fill();
    ctx.fillStyle = "rgba(245, 243, 235, 0.96)";
    ctx.fillText(fitCanvasText(ctx, displayTag, tagW - 8), x, y - r - 9.5);
    if (options.coasting?.(t0.id)) drawThinking(ctx, x + tagW / 2 + 3, y - r - 19.5, fx);
  }

  // 7. Glowing shells at their true radius
  for (const s of shells) {
    const ownerColor = replay.participants[s.ownerId]?.color || "#f5c15c";
    ctx.save();
    ctx.shadowColor = ownerColor;
    ctx.shadowBlur = 10;
    ctx.fillStyle = "#fff9e6";
    ctx.beginPath();
    ctx.arc(s.x, s.y, rules.shellRadius, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = ownerColor;
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.restore();
  }

  // 8. Ricochet sparks, explosions, kill callouts and fault / disqualification callouts
  const fxStart = Math.max(0, idx0 - 30);
  for (let fi = fxStart; fi <= idx0; fi++) {
    const f = frames[fi];
    if (!f) continue;
    const age = fx - fi;
    for (const ev of f.events) {
      if (ev.type === "bounce" && age <= 7) {
        const a = Math.max(0, 1 - age / 7);
        ctx.strokeStyle = `rgba(255, 224, 112, ${a.toFixed(2)})`;
        ctx.lineWidth = 1.9;
        for (let k = 0; k < 5; k++) {
          const ang = seeded01(ev.shellId * 19 + ev.tick + k) * Math.PI * 2;
          const d1 = 2 + age * 1.4;
          const d2 = 7 + age * 3.1;
          ctx.beginPath();
          ctx.moveTo(ev.x + Math.cos(ang) * d1, ev.y + Math.sin(ang) * d1);
          ctx.lineTo(ev.x + Math.cos(ang) * d2, ev.y + Math.sin(ang) * d2);
          ctx.stroke();
        }
      }
      if (ev.type === "kill" && age <= 18) {
        const a = Math.max(0, 1 - age / 18);
        if (age <= 15) {
          const ea = 1 - age / 15;
          const expGrad = ctx.createRadialGradient(ev.x, ev.y, 2, ev.x, ev.y, 18 + age * 3.8);
          expGrad.addColorStop(0, `rgba(255, 248, 210, ${(ea * 0.92).toFixed(2)})`);
          expGrad.addColorStop(0.45, `rgba(255, 118, 42, ${(ea * 0.74).toFixed(2)})`);
          expGrad.addColorStop(1, "rgba(180, 32, 18, 0)");
          ctx.fillStyle = expGrad;
          ctx.beginPath();
          ctx.arc(ev.x, ev.y, 18 + age * 3.8, 0, Math.PI * 2);
          ctx.fill();

          ctx.strokeStyle = `rgba(255, 206, 130, ${(ea * 0.85).toFixed(2)})`;
          ctx.lineWidth = 2.2;
          ctx.beginPath();
          ctx.arc(ev.x, ev.y, 10 + age * 4.4, 0, Math.PI * 2);
          ctx.stroke();
        }

        const label = ev.cause === "zone" ? "OUTSIDE SAFE ZONE!" :
          ev.selfKill ? "SELF-KILL!" : ev.ricochet ? "BANK-SHOT KILL!" : "ELIMINATED!";
        ctx.fillStyle = ev.selfKill
          ? `rgba(255, 112, 104, ${a.toFixed(2)})`
          : ev.ricochet
            ? `rgba(255, 224, 102, ${a.toFixed(2)})`
            : `rgba(255, 240, 210, ${a.toFixed(2)})`;
        ctx.font = "800 12px JetBrains Mono, monospace";
        ctx.textAlign = "center";
        ctx.fillText(label, ev.x, ev.y - 16 - age * 1.5);
      }
      if (ev.type === "fault") {
        const span = ev.disqualified ? 30 : 16;
        if (age > span) continue;
        const tank = f.tanks.find((t) => t.id === ev.tankId);
        if (!tank) continue;
        const a = Math.max(0, 1 - age / span);
        ctx.fillStyle = ev.disqualified ? `rgba(255, 112, 104, ${a.toFixed(2)})` : `rgba(242, 193, 78, ${a.toFixed(2)})`;
        ctx.font = "800 11px JetBrains Mono, monospace";
        ctx.textAlign = "center";
        ctx.fillText(ev.disqualified ? "DISQUALIFIED" : faultLabel(ev.reason), tank.x, tank.y + rules.tankRadius + 16 + age * 0.6);
      }
    }
  }

  ctx.restore();

  // 9. Screen overlays: kill cam, then the result once the last frame is reached
  if (options.camera) drawKillCamOverlay(ctx, width, height, options.camera, ui);
  if (time >= last) {
    const result = classicResult(replay);
    drawResultBanner(ctx, width, result.text, result.color, ui, letterbox(height, options.camera, ui));
  }
}
