import React, { useEffect, useMemo, useRef, useState } from "react";
import type { MatchReplay, TacticalEvent } from "../../../src/shared/types";

interface Props {
  replay: MatchReplay | null;
}

type ViewMode = "god" | "team0" | "team1";

export const TacticalCanvas: React.FC<Props> = ({ replay }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [frameIdx, setFrameIdx] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [speed, setSpeed] = useState(1);
  const [viewMode, setViewMode] = useState<ViewMode>("god");

  const frames = replay?.tacticalFrames || [];
  const arena = replay?.tacticalArena;
  const rules = replay?.tacticalRules;

  useEffect(() => {
    setFrameIdx(0);
    setPlaying(Boolean(replay && frames.length > 0));
  }, [replay, frames.length]);

  useEffect(() => {
    if (!replay || !rules || !playing || frames.length === 0) return;
    const msPerFrame = Math.max(12, Math.round((rules.dt * 1000) / speed));
    const timer = window.setInterval(() => {
      setFrameIdx((prev) => {
        if (prev + 1 >= frames.length) {
          setPlaying(false);
          return prev;
        }
        return prev + 1;
      });
    }, msPerFrame);
    return () => window.clearInterval(timer);
  }, [replay, rules, playing, speed, frames.length]);

  const notableEvents = useMemo(() => {
    const out: TacticalEvent[] = [];
    for (const f of frames) {
      for (const ev of f.events) {
        if (ev.type === "kill" || ev.type === "ram" || ev.type === "hit" || ev.type === "fault") {
          out.push(ev);
        }
      }
    }
    return out;
  }, [frames]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !replay || !arena || !rules || frames.length === 0) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const safeIdx = Math.max(0, Math.min(frameIdx, frames.length - 1));
    const frame = frames[safeIdx];
    const { width, height, cols, rows, cellSize, walls, bushes, depots } = arena;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
      canvas.width = width * dpr;
      canvas.height = height * dpr;
    }

    const teamIdx: 0 | 1 | null = viewMode === "team0" ? 0 : viewMode === "team1" ? 1 : null;
    const teamView = teamIdx === null ? -1 : teamIdx;
    const exploredSet = teamIdx !== null ? new Set(frame.exploredCells[teamIdx]) : null;
    const visibleSet = teamIdx !== null ? new Set(frame.visibleCells[teamIdx]) : null;

    const isCellExplored = (x: number, y: number): boolean => {
      if (!exploredSet) return true;
      const c = Math.max(0, Math.min(cols - 1, Math.floor(x / cellSize)));
      const r = Math.max(0, Math.min(rows - 1, Math.floor(y / cellSize)));
      return exploredSet.has(r * cols + c);
    };

    const isCellVisible = (x: number, y: number): boolean => {
      if (!visibleSet) return true;
      const c = Math.max(0, Math.min(cols - 1, Math.floor(x / cellSize)));
      const r = Math.max(0, Math.min(rows - 1, Math.floor(y / cellSize)));
      return visibleSet.has(r * cols + c);
    };

    ctx.save();
    ctx.scale(dpr, dpr);

    // Base floor
    ctx.fillStyle = "#191d23";
    ctx.fillRect(0, 0, width, height);

    // Grid lines
    ctx.strokeStyle = "rgba(255,255,255,0.045)";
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

    // In God View, lightly tint active vision cells so squad scouting is visually clear
    if (teamView === -1) {
      const v0 = new Set(frame.visibleCells[0]);
      const v1 = new Set(frame.visibleCells[1]);
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const idx = r * cols + c;
          const seen0 = v0.has(idx);
          const seen1 = v1.has(idx);
          if (seen0 && seen1) {
            ctx.fillStyle = "rgba(180, 155, 195, 0.09)";
          } else if (seen0) {
            ctx.fillStyle = "rgba(201, 100, 66, 0.075)";
          } else if (seen1) {
            ctx.fillStyle = "rgba(47, 107, 138, 0.085)";
          } else {
            continue;
          }
          ctx.fillRect(c * cellSize, r * cellSize, cellSize, cellSize);
        }
      }
    }

    // Resupply Depots
    for (const d of depots) {
      if (!isCellExplored(d.x, d.y)) continue;
      ctx.fillStyle = "rgba(235, 179, 52, 0.16)";
      ctx.strokeStyle = "rgba(235, 179, 52, 0.75)";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(d.x, d.y, d.radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = "rgba(255, 224, 130, 0.9)";
      ctx.font = "700 10px Inter, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("AMMO", d.x, d.y + 4);
    }

    // Concealment Bushes
    for (const b of bushes) {
      if (!isCellExplored(b.x, b.y)) continue;
      ctx.fillStyle = "rgba(56, 138, 76, 0.34)";
      ctx.strokeStyle = "rgba(96, 190, 114, 0.65)";
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    // Shrinking Safe Zone shading & border
    const sz = frame.safeZone;
    if (sz.minX > 0.5 || sz.minY > 0.5) {
      ctx.fillStyle = "rgba(210, 48, 40, 0.18)";
      ctx.fillRect(0, 0, width, sz.minY);
      ctx.fillRect(0, sz.maxY, width, height - sz.maxY);
      ctx.fillRect(0, sz.minY, sz.minX, sz.maxY - sz.minY);
      ctx.fillRect(sz.maxX, sz.minY, width - sz.maxX, sz.maxY - sz.minY);

      ctx.strokeStyle = "rgba(240, 82, 70, 0.9)";
      ctx.lineWidth = 2.5;
      ctx.setLineDash([8, 6]);
      ctx.strokeRect(sz.minX, sz.minY, sz.maxX - sz.minX, sz.maxY - sz.minY);
      ctx.setLineDash([]);
    }

    // Shell trails
    const lookback = 8;
    const startF = Math.max(0, safeIdx - lookback);
    const trailMap = new Map<number, Array<{ x: number; y: number; ownerTeam: number }>>();
    for (let fi = startF; fi <= safeIdx; fi++) {
      const f = frames[fi];
      if (!f) continue;
      for (const s of f.shells) {
        if (teamView >= 0 && s.ownerTeam !== teamView && !isCellVisible(s.x, s.y)) continue;
        if (!trailMap.has(s.id)) trailMap.set(s.id, []);
        trailMap.get(s.id)!.push({ x: s.x, y: s.y, ownerTeam: s.ownerTeam });
      }
    }
    for (const pts of trailMap.values()) {
      if (pts.length < 2) continue;
      ctx.strokeStyle = pts[0].ownerTeam === 0 ? "#e07a58" : "#4ea3cc";
      ctx.globalAlpha = 0.4;
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    // Sound Pings (pulsing rings)
    for (const ping of frame.soundPings) {
      if (teamView >= 0 && ping.targetTeam !== teamView) continue;
      const age = Math.max(0, frame.tick - ping.tick);
      const alpha = Math.max(0.15, 1 - age / 14);
      ctx.strokeStyle = ping.kind === "ram" ? `rgba(80, 220, 240, ${alpha})` : `rgba(255, 198, 72, ${alpha})`;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(ping.x, ping.y, 10 + age * 2.6, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Combat FX (bounces, ram shockwaves, hits, kills)
    const fxStart = Math.max(0, safeIdx - 12);
    for (let fi = fxStart; fi <= safeIdx; fi++) {
      const f = frames[fi];
      if (!f) continue;
      const age = safeIdx - fi;
      for (const ev of f.events) {
        if (ev.type === "bounce" && age <= 7 && (teamView < 0 || isCellVisible(ev.x, ev.y))) {
          ctx.strokeStyle = `rgba(255, 214, 102, ${1 - age / 8})`;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(ev.x, ev.y, 4 + age * 2, 0, Math.PI * 2);
          ctx.stroke();
        }
        if (ev.type === "ram" && age <= 10) {
          ctx.strokeStyle = `rgba(94, 228, 255, ${1 - age / 11})`;
          ctx.lineWidth = 3;
          ctx.beginPath();
          ctx.arc(ev.x, ev.y, 8 + age * 3, 0, Math.PI * 2);
          ctx.stroke();
        }
        if (ev.type === "kill") {
          const alpha = Math.max(0, 1 - age / 13);
          ctx.fillStyle = `rgba(235, 92, 62, ${alpha * 0.45})`;
          ctx.beginPath();
          ctx.arc(ev.x, ev.y, 12 + age * 3.5, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    // Walls (in team view, draw only walls adjacent to explored cells!)
    ctx.strokeStyle = "#ded9ca";
    ctx.lineWidth = rules.wallThickness;
    ctx.lineCap = "round";
    for (const w of walls) {
      if (exploredSet) {
        const mx = (w.x1 + w.x2) * 0.5;
        const my = (w.y1 + w.y2) * 0.5;
        const seen =
          isCellExplored(mx - 6, my - 6) ||
          isCellExplored(mx + 6, my + 6) ||
          isCellExplored(mx - 6, my + 6) ||
          isCellExplored(mx + 6, my - 6);
        if (!seen) continue;
      }
      ctx.beginPath();
      ctx.moveTo(w.x1, w.y1);
      ctx.lineTo(w.x2, w.y2);
      ctx.stroke();
    }

    // Shells
    for (const s of frame.shells) {
      if (teamView >= 0 && s.ownerTeam !== teamView && !isCellVisible(s.x, s.y)) continue;
      ctx.fillStyle = "#fff5d6";
      ctx.beginPath();
      ctx.arc(s.x, s.y, rules.shellRadius + 1, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = s.ownerTeam === 0 ? "#c96442" : "#2f6b8a";
      ctx.lineWidth = 1.8;
      ctx.stroke();
    }

    // Tanks (hull + independent turret + frontal armor stripe + HP pips + ammo + reload ring)
    for (const t of frame.tanks) {
      if (teamView >= 0 && t.team !== teamView && !isCellVisible(t.x, t.y)) continue;
      const color = t.team === 0 ? "#c96442" : "#2f6b8a";
      const r = rules.tankRadius;

      if (!t.alive) {
        ctx.save();
        ctx.translate(t.x, t.y);
        ctx.strokeStyle = "rgba(255,255,255,0.22)";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(-8, -8);
        ctx.lineTo(8, 8);
        ctx.moveTo(8, -8);
        ctx.lineTo(-8, 8);
        ctx.stroke();
        ctx.restore();
        continue;
      }

      // Stationary reload progress ring
      if (t.reloadingProgress > 0) {
        ctx.strokeStyle = "#f2c14e";
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(t.x, t.y, r + 6, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * t.reloadingProgress);
        ctx.stroke();
      }

      // Hull
      ctx.save();
      ctx.translate(t.x, t.y);
      ctx.rotate(t.hullAngle);
      ctx.fillStyle = color;
      ctx.strokeStyle = "#101216";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.roundRect(-r, -r * 0.85, r * 2, r * 1.7, 5);
      ctx.fill();
      ctx.stroke();
      // Thick frontal armor indicator bar on front edge (+X)
      ctx.fillStyle = "#f7e7b4";
      ctx.fillRect(r - 3.5, -r * 0.65, 3.5, r * 1.3);
      ctx.restore();

      // Independent Turret
      ctx.save();
      ctx.translate(t.x, t.y);
      ctx.rotate(t.turretAngle);
      ctx.fillStyle = "#f2efe6";
      ctx.strokeStyle = "#101216";
      ctx.lineWidth = 1.6;
      ctx.fillRect(0, -2.8, r + 9, 5.6);
      ctx.strokeRect(0, -2.8, r + 9, 5.6);
      ctx.fillStyle = "#20242c";
      ctx.beginPath();
      ctx.arc(0, 0, r * 0.44, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      // 3-pip HP bar & ammo counter above tank
      const barW = 28;
      const pipW = 8;
      for (let h = 0; h < rules.maxHp; h++) {
        ctx.fillStyle = h < t.hp ? "#5ad67d" : "rgba(255,255,255,0.18)";
        ctx.fillRect(t.x - barW / 2 + h * 10, t.y - r - 12, pipW, 4);
      }
      ctx.fillStyle = t.ammo <= 4 ? "#ff8c6b" : "rgba(245, 243, 235, 0.9)";
      ctx.font = "600 10px JetBrains Mono, monospace";
      ctx.textAlign = "center";
      ctx.fillText(`#${t.id} · ${t.ammo}`, t.x, t.y - r - 16);
    }

    // Burning wreck smoke clouds (drawn over tanks to visually block sight)
    for (const sm of frame.smokes) {
      if (teamView >= 0 && !isCellExplored(sm.x, sm.y)) continue;
      const grad = ctx.createRadialGradient(sm.x, sm.y, 6, sm.x, sm.y, sm.radius);
      grad.addColorStop(0, "rgba(72, 62, 58, 0.88)");
      grad.addColorStop(0.65, "rgba(52, 48, 48, 0.72)");
      grad.addColorStop(1, "rgba(40, 38, 40, 0.12)");
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(sm.x, sm.y, sm.radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "rgba(255, 200, 140, 0.85)";
      ctx.font = "600 10px JetBrains Mono, monospace";
      ctx.textAlign = "center";
      ctx.fillText(`SMOKE ${sm.ttl.toFixed(1)}s`, sm.x, sm.y + 3);
    }

    // 3-State Fog of War Shroud Overlay when viewing Red or Blue Squad perspective
    if (exploredSet && visibleSet) {
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const idx = r * cols + c;
          if (visibleSet.has(idx)) continue;
          ctx.fillStyle = exploredSet.has(idx)
            ? "rgba(12, 15, 20, 0.56)"   // State 1: Explored memory (dimmed)
            : "rgba(7, 9, 13, 0.94)";    // State 0: Unexplored (shrouded)
          ctx.fillRect(c * cellSize, r * cellSize, cellSize, cellSize);
        }
      }
    }

    // Final winner banner
    if (safeIdx >= frames.length - 1) {
      const winner = replay.winnerSeat !== null ? replay.participants[replay.winnerSeat] : null;
      const text = winner
        ? `WINNER: ${winner.name} (${winner.seat === 0 ? "Red" : "Blue"} Squad)`
        : "DRAW — TIME LIMIT REACHED";
      ctx.fillStyle = "rgba(18, 21, 26, 0.84)";
      ctx.fillRect(width / 2 - 220, 16, 440, 38);
      ctx.strokeStyle = winner ? winner.color : "#b7b2a6";
      ctx.lineWidth = 2;
      ctx.strokeRect(width / 2 - 220, 16, 440, 38);
      ctx.fillStyle = "#ffffff";
      ctx.font = "700 14px Inter, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(text, width / 2, 40);
    }

    ctx.restore();
  }, [replay, arena, rules, frames, frameIdx, viewMode]);

  if (!replay || !arena || !rules || frames.length === 0) {
    return (
      <div className="canvas-wrap" style={{ padding: 48, textAlign: "center", color: "#9da3ae" }}>
        Select two 2v2 Tactical Fog squads and click <strong>Run Match</strong> to watch unknown-map exploration,
        bushes, ammo depots, ramming, wreck smoke, and ricochet combat.
      </div>
    );
  }

  const safeIdx = Math.max(0, Math.min(frameIdx, frames.length - 1));
  const cur = frames[safeIdx];
  const exploredPct0 = Math.round((cur.exploredCells[0].length / (arena.cols * arena.rows)) * 100);
  const exploredPct1 = Math.round((cur.exploredCells[1].length / (arena.cols * arena.rows)) * 100);

  return (
    <div>
      <div className="hud-row">
        {replay.participants.map((p) => {
          const squadTanks = cur.tanks.filter((t) => t.team === p.seat);
          const aliveCnt = squadTanks.filter((t) => t.alive).length;
          const totalHp = squadTanks.reduce((a, t) => a + t.hp, 0);
          const expPct = p.seat === 0 ? exploredPct0 : exploredPct1;
          return (
            <div key={p.seat} className={`tank-pill ${aliveCnt === 0 ? "dead" : ""}`}>
              <span className="color-dot" style={{ background: p.color }} />
              <strong>{p.name}</strong>
              <span className="badge badge-blue mono">{p.model || "squad"}</span>
              <span className="badge badge-green mono">
                {aliveCnt}/2 alive · {totalHp} HP
              </span>
              <span className="badge badge-neutral mono">Map {expPct}%</span>
              <span className="badge badge-neutral mono">{p.avgTickMs}ms</span>
            </div>
          );
        })}
        <div className="tank-pill mono">
          Seed #{replay.seed} · {(cur.tick * rules.dt).toFixed(1)}s / {(replay.totalTicks * rules.dt).toFixed(1)}s
        </div>
      </div>

      <div className="row" style={{ marginBottom: 8, justifyContent: "space-between" }}>
        <div className="row" style={{ gap: 6 }}>
          <span style={{ fontSize: 12.5, fontWeight: 700, color: "var(--ink-muted)" }}>Fog Perspective:</span>
          <button
            className={`btn btn-sm ${viewMode === "god" ? "btn-primary" : ""}`}
            onClick={() => setViewMode("god")}
          >
            Spectator (God View)
          </button>
          <button
            className={`btn btn-sm ${viewMode === "team0" ? "btn-primary" : ""}`}
            onClick={() => setViewMode("team0")}
          >
            Red Squad Fog ({exploredPct0}%)
          </button>
          <button
            className={`btn btn-sm ${viewMode === "team1" ? "btn-primary" : ""}`}
            onClick={() => setViewMode("team1")}
          >
            Blue Squad Fog ({exploredPct1}%)
          </button>
        </div>
        <div style={{ fontSize: 11.5, color: "var(--ink-subtle)" }}>
          Green=Bush · Amber=Depot · Gray=10s Smoke · Red Dash=SafeZone
        </div>
      </div>

      <div className="canvas-wrap">
        <canvas ref={canvasRef} className="arena-canvas" />
      </div>

      <div className="playback-bar">
        <button
          className="btn btn-primary btn-sm"
          onClick={() => {
            if (safeIdx >= frames.length - 1) setFrameIdx(0);
            setPlaying((p) => !p);
          }}
        >
          {playing ? "Pause" : safeIdx >= frames.length - 1 ? "Replay" : "Play"}
        </button>

        <input
          type="range"
          min={0}
          max={Math.max(0, frames.length - 1)}
          value={safeIdx}
          onChange={(e) => {
            setPlaying(false);
            setFrameIdx(Number(e.target.value));
          }}
        />

        <div className="row" style={{ gap: 4 }}>
          {[0.5, 1, 2, 4].map((s) => (
            <button
              key={s}
              className={`btn btn-sm ${speed === s ? "btn-secondary" : ""}`}
              onClick={() => setSpeed(s)}
            >
              {s}x
            </button>
          ))}
        </div>
      </div>

      {notableEvents.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <div style={{ fontSize: 12, fontWeight: 700, color: "var(--ink-muted)", marginBottom: 6 }}>
            Tactical Combat Feed ({notableEvents.length} events)
          </div>
          <div className="event-feed">
            {notableEvents.slice(-30).map((ev, idx) => {
              if (ev.type === "hit") {
                return (
                  <div key={idx} className="event-row">
                    <span className="mono">[t={ev.tick}]</span> Tank #{ev.shooterId} hit Tank #{ev.victimId}{" "}
                    <span className="badge badge-neutral mono">{ev.arc.toUpperCase()} -{ev.damage}HP</span>
                    {ev.ricochet && (
                      <span className="badge badge-amber" style={{ marginLeft: 5 }}>
                        Ricochet +1
                      </span>
                    )}
                    {ev.friendlyFire && (
                      <span className="badge badge-red" style={{ marginLeft: 5 }}>
                        Friendly Fire
                      </span>
                    )}
                  </div>
                );
              }
              if (ev.type === "ram") {
                return (
                  <div key={idx} className="event-row">
                    <span className="mono">[t={ev.tick}]</span>{" "}
                    <span className="badge badge-blue">RAM</span> Tank #{ev.tankA} ({ev.arcA} -{ev.dmgA}HP) ↔ Tank #
                    {ev.tankB} ({ev.arcB} -{ev.dmgB}HP)
                  </div>
                );
              }
              if (ev.type === "kill") {
                return (
                  <div key={idx} className="event-row">
                    <span className="mono">[t={ev.tick}]</span>{" "}
                    <strong>
                      Tank #{ev.victimId} destroyed ({ev.cause})
                    </strong>
                    {ev.killerId !== null && ` by Tank #${ev.killerId}`}
                    {ev.ricochet && (
                      <span className="badge badge-amber" style={{ marginLeft: 5 }}>
                        Bank-Shot Kill
                      </span>
                    )}
                  </div>
                );
              }
              if (ev.type === "fault") {
                return (
                  <div key={idx} className="event-row" style={{ color: "var(--red)" }}>
                    <span className="mono">[t={ev.tick}]</span> Team {ev.team} fault: {ev.reason}
                  </div>
                );
              }
              return null;
            })}
          </div>
        </div>
      )}
    </div>
  );
};
