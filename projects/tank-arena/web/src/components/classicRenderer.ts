import type { MatchReplay } from "../../../src/shared/types";
import { fitCanvasText, shortStrategyName } from "../format";

export interface ClassicRenderOptions {
  showTrails: boolean;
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

/**
 * High-craft 60 FPS interpolated Classic Ricochet 2D renderer.
 * Shared across inline ArenaCanvas and Fullscreen Cinema Modal.
 */
export function renderClassicFrame(
  ctx: CanvasRenderingContext2D,
  replay: MatchReplay,
  floatFrame: number,
  options: ClassicRenderOptions
): void {
  const frames = replay.frames;
  if (!frames || frames.length === 0) return;

  const clampedFloat = Math.max(0, Math.min(floatFrame, frames.length - 1));
  const idx0 = Math.floor(clampedFloat);
  const idx1 = Math.min(frames.length - 1, idx0 + 1);
  const alpha = clampedFloat - idx0;

  const f0 = frames[idx0];
  const f1 = frames[idx1];
  const { width, height, cols, rows, cellSize, walls } = replay.arena;
  const rules = replay.rules;

  // 1. Tactical slate arena floor with radial vignette & subtle elevation checkerboard
  const bgGrad = ctx.createRadialGradient(
    width * 0.5,
    height * 0.5,
    width * 0.12,
    width * 0.5,
    height * 0.5,
    width * 0.72
  );
  bgGrad.addColorStop(0, "#232a27");
  bgGrad.addColorStop(1, "#161b1d");
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, width, height);

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if ((r + c) % 2 === 0) {
        ctx.fillStyle = "rgba(255, 255, 255, 0.018)";
        ctx.fillRect(c * cellSize, r * cellSize, cellSize, cellSize);
      }
    }
  }

  ctx.strokeStyle = "rgba(180, 200, 190, 0.065)";
  ctx.lineWidth = 1;
  for (let x = cellSize; x < width; x += cellSize) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
    ctx.stroke();
  }
  for (let y = cellSize; y < height; y += cellSize) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.stroke();
  }

  // Subtle sector coordinates (A..J, 1..7)
  ctx.fillStyle = "rgba(195, 210, 200, 0.22)";
  ctx.font = "600 10px JetBrains Mono, monospace";
  ctx.textAlign = "left";
  for (let c = 0; c < cols; c++) {
    ctx.fillText(String.fromCharCode(65 + c), c * cellSize + 6, 13);
  }
  for (let r = 0; r < rows; r++) {
    ctx.fillText(String(r + 1), 5, r * cellSize + 24);
  }

  // 2. Persistent fading tank tread marks (last 22 frames)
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
      const nx = -Math.sin(a.angle) * 8.5;
      const ny = Math.cos(a.angle) * 8.5;
      ctx.beginPath();
      ctx.moveTo(a.x + nx, a.y + ny);
      ctx.lineTo(b.x + nx, b.y + ny);
      ctx.moveTo(a.x - nx, a.y - ny);
      ctx.lineTo(b.x - nx, b.y - ny);
      ctx.stroke();
    }
  }

  // 2.5 Classic shrinking safe zone overlay (after shrinkStartTick = 1500)
  if (f0.safeZone) {
    const z = f0.safeZone;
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

  // 3. 3D-Beveled Steel Ricochet Walls (shadow + steel core + metallic highlight)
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

  // 4. Interpolated shell positions & glowing tapered tracer trails
  const f1ShellById = new Map(f1.shells.map((s) => [s.id, s]));
  const interpShells = f0.shells.map((s) => {
    const next = f1ShellById.get(s.id);
    const x =
      next && Math.hypot(next.x - s.x, next.y - s.y) < 55
        ? lerp(s.x, next.x, alpha)
        : s.x + s.vx * rules.dt * alpha;
    const y =
      next && Math.hypot(next.x - s.x, next.y - s.y) < 55
        ? lerp(s.y, next.y, alpha)
        : s.y + s.vy * rules.dt * alpha;
    return { ...s, x, y };
  });

  if (options.showTrails) {
    const lookback = 10;
    const startF = Math.max(0, idx0 - lookback);
    const trailMap = new Map<number, Array<{ x: number; y: number; ownerId: number }>>();
    for (let fi = startF; fi <= idx0; fi++) {
      const f = frames[fi];
      if (!f) continue;
      for (const s of f.shells) {
        if (!trailMap.has(s.id)) trailMap.set(s.id, []);
        trailMap.get(s.id)!.push({ x: s.x, y: s.y, ownerId: s.ownerId });
      }
    }
    for (const s of interpShells) {
      const pts = trailMap.get(s.id);
      if (!pts || pts.length < 1) continue;
      const allPts = [...pts, { x: s.x, y: s.y, ownerId: s.ownerId }];
      const ownerColor = replay.participants[s.ownerId]?.color || "#f5c15c";
      for (let i = 1; i < allPts.length; i++) {
        const frac = i / allPts.length;
        ctx.strokeStyle = ownerColor;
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

  // Track recent firing per tank for cannon recoil & muzzle flash
  const recentFireAge = new Map<number, number>();
  for (let fi = Math.max(0, idx0 - 4); fi <= idx0; fi++) {
    const f = frames[fi];
    if (!f) continue;
    for (const ev of f.events) {
      if (ev.type === "fire") {
        const age = clampedFloat - fi;
        const prev = recentFireAge.get(ev.tankId);
        if (prev === undefined || age < prev) recentFireAge.set(ev.tankId, age);
      }
    }
  }

  // 5. Detailed Armored Tanks (interpolated motion, animated tracks, recoil, muzzle flash, charred wreck)
  for (let ti = 0; ti < f0.tanks.length; ti++) {
    const t0 = f0.tanks[ti];
    const t1 = f1.tanks[ti] || t0;
    const x = lerp(t0.x, t1.x, alpha);
    const y = lerp(t0.y, t1.y, alpha);
    const angle = lerpAngle(t0.angle, t1.angle, alpha);

    const part = replay.participants[t0.id];
    const baseColor = part?.color || "#c96442";
    const bodyLight = shadeColor(baseColor, 1.18);
    const bodyDark = shadeColor(baseColor, 0.72);
    const turretFill = shadeColor(baseColor, 1.32);
    const r = rules.tankRadius;

    if (!t0.alive) {
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(angle);
      ctx.fillStyle = "#222428";
      ctx.strokeStyle = "#484440";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.roundRect(-r, -r * 0.82, r * 2, r * 1.64, 4);
      ctx.fill();
      ctx.stroke();
      ctx.strokeStyle = "rgba(255, 118, 52, 0.45)";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(-7, -7);
      ctx.lineTo(7, 7);
      ctx.moveTo(7, -7);
      ctx.lineTo(-7, 7);
      ctx.stroke();
      ctx.restore();
      continue;
    }

    const fireAge = recentFireAge.get(t0.id);
    const recoil = fireAge !== undefined && fireAge < 3 ? (1 - fireAge / 3) * 4.5 : 0;

    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);

    // Ground shadow
    ctx.fillStyle = "rgba(0, 0, 0, 0.45)";
    ctx.beginPath();
    ctx.roundRect(-r - 1, -r * 0.92 + 3, r * 2 + 4, r * 1.84 + 2, 5);
    ctx.fill();

    // Dual armored caterpillar tracks
    ctx.fillStyle = "#171a1f";
    ctx.fillRect(-r - 1.5, -r * 0.98, r * 2 + 3, 5.2);
    ctx.fillRect(-r - 1.5, r * 0.98 - 5.2, r * 2 + 3, 5.2);

    // Animated track cleat ribs
    const moveDelta = Math.hypot(t1.x - t0.x, t1.y - t0.y);
    const treadPhase = moveDelta > 0.2 ? (clampedFloat * 2.5) % 5 : 0;
    ctx.fillStyle = "#3a404a";
    for (let tx = -r + treadPhase; tx < r; tx += 5) {
      ctx.fillRect(tx, -r * 0.98 + 0.6, 2, 4);
      ctx.fillRect(tx, r * 0.98 - 4.6, 2, 4);
    }

    // Sloped metallic armored hull
    const hullGrad = ctx.createLinearGradient(-r, -r, r, r);
    hullGrad.addColorStop(0, bodyLight);
    hullGrad.addColorStop(1, bodyDark);
    ctx.fillStyle = hullGrad;
    ctx.strokeStyle = "#0e1116";
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.roundRect(-r, -r * 0.72, r * 2, r * 1.44, 4);
    ctx.fill();
    ctx.stroke();

    // Rear engine deck grille
    ctx.fillStyle = "rgba(15, 18, 22, 0.55)";
    ctx.fillRect(-r + 2.5, -r * 0.45, 5.5, r * 0.9);
    ctx.strokeStyle = "rgba(255,255,255,0.16)";
    ctx.lineWidth = 1;
    for (let gy = -r * 0.35; gy <= r * 0.36; gy += 3) {
      ctx.beginPath();
      ctx.moveTo(-r + 3, gy);
      ctx.lineTo(-r + 7.5, gy);
      ctx.stroke();
    }

    // Cannon barrel + muzzle brake + recoil
    const barrelLen = r + 10 - recoil;
    ctx.fillStyle = "#d9dee4";
    ctx.strokeStyle = "#101318";
    ctx.lineWidth = 1.4;
    ctx.fillRect(2 - recoil, -2.5, barrelLen, 5);
    ctx.strokeRect(2 - recoil, -2.5, barrelLen, 5);
    ctx.fillStyle = "#2b313b";
    ctx.fillRect(barrelLen, -3.6, 4.5, 7.2);

    // Muzzle flash cone on fire!
    if (fireAge !== undefined && fireAge < 2.2) {
      const mAlpha = 1 - fireAge / 2.2;
      const flashLen = 14 + fireAge * 4;
      const flashGrad = ctx.createRadialGradient(barrelLen + 5, 0, 1, barrelLen + 8, 0, flashLen);
      flashGrad.addColorStop(0, `rgba(255, 252, 220, ${mAlpha.toFixed(2)})`);
      flashGrad.addColorStop(0.5, `rgba(255, 168, 48, ${(mAlpha * 0.85).toFixed(2)})`);
      flashGrad.addColorStop(1, "rgba(255, 72, 24, 0)");
      ctx.fillStyle = flashGrad;
      ctx.beginPath();
      ctx.moveTo(barrelLen + 4, -3);
      ctx.lineTo(barrelLen + 4 + flashLen, -8);
      ctx.lineTo(barrelLen + 4 + flashLen * 1.15, 0);
      ctx.lineTo(barrelLen + 4 + flashLen, 8);
      ctx.lineTo(barrelLen + 4, 3);
      ctx.closePath();
      ctx.fill();
    }

    // Chamfered hexagonal turret housing
    ctx.fillStyle = turretFill;
    ctx.strokeStyle = "#0e1116";
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(8, -4.5);
    ctx.lineTo(3, -7.5);
    ctx.lineTo(-7.5, -6.5);
    ctx.lineTo(-9, 0);
    ctx.lineTo(-7.5, 6.5);
    ctx.lineTo(3, 7.5);
    ctx.lineTo(8, 4.5);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Commander cupola hatch
    ctx.fillStyle = bodyDark;
    ctx.beginPath();
    ctx.arc(-2, 0, 3.2, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();

    // Name tag above tank (clean pill backdrop + auto-fitted short name so long names never collide)
    const rawName = part?.name || `Tank ${t0.id}`;
    const displayTag = shortStrategyName(rawName, 18);
    ctx.font = "700 10.5px Inter, sans-serif";
    ctx.textAlign = "center";
    const tagW = Math.min(130, ctx.measureText(displayTag).width + 10);
    ctx.fillStyle = "rgba(12, 15, 20, 0.72)";
    ctx.beginPath();
    ctx.roundRect(x - tagW / 2, y - r - 20, tagW, 14, 4);
    ctx.fill();
    ctx.fillStyle = "rgba(245, 243, 235, 0.96)";
    ctx.fillText(fitCanvasText(ctx, displayTag, tagW - 8), x, y - r - 9.5);
  }

  // 6. Glowing Shells
  for (const s of interpShells) {
    const ownerColor = replay.participants[s.ownerId]?.color || "#f5c15c";
    ctx.save();
    ctx.shadowColor = ownerColor;
    ctx.shadowBlur = 10;
    ctx.fillStyle = "#fff9e6";
    ctx.beginPath();
    ctx.arc(s.x, s.y, rules.shellRadius + 1.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = ownerColor;
    ctx.lineWidth = 1.8;
    ctx.stroke();
    ctx.restore();
  }

  // 7. Ricochet Spark Showers & Multi-Ring Explosions + Kill Callouts
  const fxStart = Math.max(0, idx0 - 18);
  for (let fi = fxStart; fi <= idx0; fi++) {
    const f = frames[fi];
    if (!f) continue;
    const age = clampedFloat - fi;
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
    }
  }

  // 8. Final frame winner banner (dynamically sized to text width so long names never overflow)
  if (idx0 >= frames.length - 1) {
    const winner = replay.winnerSeat !== null ? replay.participants[replay.winnerSeat] : null;
    const rawBanner = winner
      ? `WINNER: ${winner.name} (${winner.model || "bot"})`
      : "DRAW — ROUND LIMIT REACHED";
    ctx.font = "700 14px Inter, sans-serif";
    ctx.textAlign = "center";
    const maxBannerW = width - 48;
    const fittedText = fitCanvasText(ctx, rawBanner, maxBannerW - 36);
    const bw = Math.max(320, Math.min(maxBannerW, Math.ceil(ctx.measureText(fittedText).width) + 38));
    ctx.fillStyle = "rgba(12, 15, 20, 0.88)";
    ctx.beginPath();
    ctx.roundRect(width / 2 - bw / 2, 14, bw, 38, 8);
    ctx.fill();
    ctx.strokeStyle = winner ? winner.color : "#b7b2a6";
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = "#ffffff";
    ctx.fillText(fittedText, width / 2, 38);
  }
}
