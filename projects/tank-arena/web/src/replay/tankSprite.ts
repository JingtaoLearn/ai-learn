/** Corner of the drawn tracks at a nominal radius of 14: the sprite is scaled so it lands on the hit circle. */
const SPRITE_REACH = Math.hypot(15.5, 13.72) / 14;

export interface TankLook {
  light: string;
  dark: string;
  turret: string;
}

export interface TankPose {
  x: number;
  y: number;
  hull: number;
  turret: number;
  r: number;
  /** Track rib offset; 0 when standing still. */
  treadPhase: number;
  /** Frames since this tank fired, or null. */
  fireAge: number | null;
  /** Gold front plate on the hull's facing side (Tactical Fog armour). */
  frontPlate: boolean;
}

/** A live tank drawn inside its hit circle, barrel tip at the muzzle where shells spawn. */
export function drawTank(ctx: CanvasRenderingContext2D, p: TankPose, look: TankLook): void {
  const r = 14;
  const k = p.r / (r * SPRITE_REACH);
  const recoil = p.fireAge !== null && p.fireAge < 3 ? (1 - p.fireAge / 3) * 4.5 : 0;

  ctx.save();
  ctx.translate(p.x, p.y);
  ctx.rotate(p.hull);
  ctx.scale(k, k);

  ctx.fillStyle = "rgba(0, 0, 0, 0.45)";
  ctx.beginPath();
  ctx.roundRect(-r - 1, -r * 0.92 + 3, r * 2 + 4, r * 1.84 + 2, 5);
  ctx.fill();

  ctx.fillStyle = "#171a1f";
  ctx.fillRect(-r - 1.5, -r * 0.98, r * 2 + 3, 5.2);
  ctx.fillRect(-r - 1.5, r * 0.98 - 5.2, r * 2 + 3, 5.2);
  ctx.fillStyle = "#3a404a";
  for (let tx = -r + p.treadPhase; tx < r; tx += 5) {
    ctx.fillRect(tx, -r * 0.98 + 0.6, 2, 4);
    ctx.fillRect(tx, r * 0.98 - 4.6, 2, 4);
  }

  const hullGrad = ctx.createLinearGradient(-r, -r, r, r);
  hullGrad.addColorStop(0, look.light);
  hullGrad.addColorStop(1, look.dark);
  ctx.fillStyle = hullGrad;
  ctx.strokeStyle = "#0e1116";
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.roundRect(-r, -r * 0.72, r * 2, r * 1.44, 4);
  ctx.fill();
  ctx.stroke();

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

  if (p.frontPlate) {
    ctx.fillStyle = "#ffe596";
    ctx.fillRect(r - 4, -r * 0.62, 4, r * 1.24);
    ctx.fillStyle = "#101216";
    ctx.fillRect(r - 4.8, -r * 0.62, 1, r * 1.24);
  }

  // Turret frame: the barrel recoils as one piece with its brake.
  ctx.rotate(p.turret - p.hull);
  const tip = r + 14.5 - recoil;
  ctx.fillStyle = "#d9dee4";
  ctx.strokeStyle = "#101318";
  ctx.lineWidth = 1.4;
  ctx.fillRect(2 - recoil, -2.5, r + 10, 5);
  ctx.strokeRect(2 - recoil, -2.5, r + 10, 5);
  ctx.fillStyle = "#2b313b";
  ctx.fillRect(tip - 4.5, -3.6, 4.5, 7.2);

  if (p.fireAge !== null && p.fireAge < 2.2) {
    const a = 1 - p.fireAge / 2.2;
    const len = 14 + p.fireAge * 4;
    const flash = ctx.createRadialGradient(tip + 1, 0, 1, tip + 4, 0, len);
    flash.addColorStop(0, `rgba(255, 252, 220, ${a.toFixed(2)})`);
    flash.addColorStop(0.5, `rgba(255, 168, 48, ${(a * 0.85).toFixed(2)})`);
    flash.addColorStop(1, "rgba(255, 72, 24, 0)");
    ctx.fillStyle = flash;
    ctx.beginPath();
    ctx.moveTo(tip, -3);
    ctx.lineTo(tip + len, -8);
    ctx.lineTo(tip + len * 1.15, 0);
    ctx.lineTo(tip + len, 8);
    ctx.lineTo(tip, 3);
    ctx.closePath();
    ctx.fill();
  }

  ctx.fillStyle = look.turret;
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
  ctx.fillStyle = look.dark;
  ctx.beginPath();
  ctx.arc(-2, 0, 3.2, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

/**
 * A dead tank as a flat scorch decal (shells and tanks pass through wrecks), or a powered-down grey hull when
 * it was disqualified rather than destroyed.
 */
export function drawWreck(ctx: CanvasRenderingContext2D, x: number, y: number, angle: number, radius: number, disqualified: boolean): void {
  const r = 14;
  const k = radius / (r * SPRITE_REACH);
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  ctx.scale(k, k);
  ctx.globalAlpha = disqualified ? 0.75 : 0.62;
  ctx.fillStyle = disqualified ? "#4a4f57" : "#222428";
  ctx.strokeStyle = disqualified ? "#80868f" : "#484440";
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.roundRect(-r, -r * 0.82, r * 2, r * 1.64, 4);
  ctx.fill();
  ctx.stroke();
  if (!disqualified) {
    ctx.strokeStyle = "rgba(255, 118, 52, 0.55)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(-7, -7);
    ctx.lineTo(7, 7);
    ctx.moveTo(7, -7);
    ctx.lineTo(-7, 7);
    ctx.stroke();
  }
  ctx.restore();
  if (disqualified) {
    ctx.save();
    ctx.font = "800 9px JetBrains Mono, monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = "#ffb4aa";
    ctx.fillText("DQ", x, y);
    ctx.restore();
  }
}

/** Bubble with pulsing dots at (bx, by): the tank coasts on its last drive and turn while its AI still computes. */
export function drawThinking(ctx: CanvasRenderingContext2D, bx: number, by: number, time: number): void {
  ctx.save();
  ctx.fillStyle = "rgba(242, 193, 78, 0.95)";
  ctx.strokeStyle = "rgba(16, 18, 22, 0.9)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.roundRect(bx, by, 19, 10, 4);
  ctx.moveTo(bx + 3, by + 10);
  ctx.lineTo(bx - 1, by + 14);
  ctx.lineTo(bx + 7, by + 10);
  ctx.fill();
  ctx.stroke();
  for (let i = 0; i < 3; i++) {
    const a = 0.35 + 0.65 * Math.max(0, Math.sin(time * 0.35 - i * 0.9));
    ctx.fillStyle = `rgba(24, 20, 10, ${a.toFixed(2)})`;
    ctx.beginPath();
    ctx.arc(bx + 5 + i * 4.5, by + 5, 1.4, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}
