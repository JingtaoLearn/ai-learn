import React, { useEffect, useMemo, useRef, useState } from "react";
import type { MatchEvent, MatchReplay } from "../../../src/shared/types";

interface Props {
  replay: MatchReplay | null;
}

export const ArenaCanvas: React.FC<Props> = ({ replay }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [frameIdx, setFrameIdx] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [speed, setSpeed] = useState(1);
  const [showTrails, setShowTrails] = useState(true);

  useEffect(() => {
    setFrameIdx(0);
    setPlaying(Boolean(replay));
  }, [replay]);

  useEffect(() => {
    if (!replay || !playing) return;
    const msPerFrame = Math.max(12, Math.round((replay.rules.dt * 1000) / speed));
    const timer = window.setInterval(() => {
      setFrameIdx((prev) => {
        if (prev + 1 >= replay.frames.length) {
          setPlaying(false);
          return prev;
        }
        return prev + 1;
      });
    }, msPerFrame);
    return () => window.clearInterval(timer);
  }, [replay, playing, speed]);

  // Precompute notable combat events for the event log
  const notableEvents = useMemo(() => {
    if (!replay) return [] as MatchEvent[];
    const list: MatchEvent[] = [];
    for (const f of replay.frames) {
      for (const ev of f.events) {
        if (ev.type === "kill" || ev.type === "fault") list.push(ev);
      }
    }
    return list;
  }, [replay]);

  // Draw current frame to 2D Canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !replay || replay.frames.length === 0) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const safeIdx = Math.max(0, Math.min(frameIdx, replay.frames.length - 1));
    const { width, height, cellSize, walls } = replay.arena;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
      canvas.width = width * dpr;
      canvas.height = height * dpr;
    }

    ctx.save();
    ctx.scale(dpr, dpr);

    // Tactical grid background
    ctx.fillStyle = "#1a1e24";
    ctx.fillRect(0, 0, width, height);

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

    // Draw shell trails across recent frames
    if (showTrails) {
      const lookback = 10;
      const startF = Math.max(0, safeIdx - lookback);
      const trailMap = new Map<number, Array<{ x: number; y: number; ownerId: number }>>();
      for (let fi = startF; fi <= safeIdx; fi++) {
        const f = replay.frames[fi];
        if (!f) continue;
        for (const s of f.shells) {
          if (!trailMap.has(s.id)) trailMap.set(s.id, []);
          trailMap.get(s.id)!.push({ x: s.x, y: s.y, ownerId: s.ownerId });
        }
      }
      for (const pts of trailMap.values()) {
        if (pts.length < 2) continue;
        const ownerColor = replay.participants[pts[0].ownerId]?.color || "#f5c15c";
        ctx.strokeStyle = ownerColor;
        ctx.globalAlpha = 0.35;
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i++) {
          ctx.lineTo(pts[i].x, pts[i].y);
        }
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
    }

    // Draw recent ricochet bounce sparks and kill blasts
    const fxStart = Math.max(0, safeIdx - 12);
    for (let fi = fxStart; fi <= safeIdx; fi++) {
      const f = replay.frames[fi];
      if (!f) continue;
      const age = safeIdx - fi;
      for (const ev of f.events) {
        if (ev.type === "bounce" && age <= 7) {
          const alpha = 1 - age / 8;
          ctx.strokeStyle = `rgba(255, 214, 102, ${alpha})`;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(ev.x, ev.y, 4 + age * 2.2, 0, Math.PI * 2);
          ctx.stroke();
        }
        if (ev.type === "kill") {
          const alpha = Math.max(0, 1 - age / 13);
          ctx.fillStyle = `rgba(235, 92, 62, ${alpha * 0.45})`;
          ctx.beginPath();
          ctx.arc(ev.x, ev.y, 10 + age * 3.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = `rgba(255, 224, 130, ${alpha})`;
          ctx.lineWidth = 2.5;
          ctx.beginPath();
          ctx.arc(ev.x, ev.y, 6 + age * 2.5, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
    }

    // Draw maze walls
    ctx.strokeStyle = "#d9d4c5";
    ctx.lineWidth = replay.rules.wallThickness;
    ctx.lineCap = "round";
    for (const w of walls) {
      ctx.beginPath();
      ctx.moveTo(w.x1, w.y1);
      ctx.lineTo(w.x2, w.y2);
      ctx.stroke();
    }

    const frame = replay.frames[safeIdx];

    // Draw shells
    for (const s of frame.shells) {
      const ownerColor = replay.participants[s.ownerId]?.color || "#ffffff";
      ctx.fillStyle = "#fff5d6";
      ctx.beginPath();
      ctx.arc(s.x, s.y, replay.rules.shellRadius + 1, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = ownerColor;
      ctx.lineWidth = 1.8;
      ctx.stroke();
    }

    // Draw tanks
    for (const t of frame.tanks) {
      const part = replay.participants[t.id];
      const color = part?.color || "#c96442";
      const r = replay.rules.tankRadius;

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

      ctx.save();
      ctx.translate(t.x, t.y);
      ctx.rotate(t.angle);

      // Tank chassis
      ctx.fillStyle = color;
      ctx.strokeStyle = "#111317";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.roundRect(-r, -r * 0.82, r * 2, r * 1.64, 5);
      ctx.fill();
      ctx.stroke();

      // Turret barrel
      ctx.fillStyle = "#f2efe6";
      ctx.fillRect(0, -3, r + 9, 6);
      ctx.strokeRect(0, -3, r + 9, 6);

      // Turret dome
      ctx.fillStyle = "#232730";
      ctx.beginPath();
      ctx.arc(0, 0, r * 0.45, 0, Math.PI * 2);
      ctx.fill();

      ctx.restore();

      // Label above tank
      ctx.fillStyle = "rgba(245, 243, 235, 0.9)";
      ctx.font = "600 11px Inter, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(part?.name || `Tank ${t.id}`, t.x, t.y - r - 8);
    }

    // Banner on final frame
    if (safeIdx >= replay.frames.length - 1) {
      const winner = replay.winnerSeat !== null ? replay.participants[replay.winnerSeat] : null;
      const bannerText = winner
        ? `WINNER: ${winner.name} (${winner.model || "bot"})`
        : "DRAW — ROUND LIMIT REACHED";
      ctx.fillStyle = "rgba(20, 23, 28, 0.78)";
      ctx.fillRect(width / 2 - 190, 18, 380, 38);
      ctx.strokeStyle = winner ? winner.color : "#b7b2a6";
      ctx.lineWidth = 2;
      ctx.strokeRect(width / 2 - 190, 18, 380, 38);
      ctx.fillStyle = "#ffffff";
      ctx.font = "700 14px Inter, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(bannerText, width / 2, 42);
    }

    ctx.restore();
  }, [replay, frameIdx, showTrails]);

  if (!replay || replay.frames.length === 0) {
    return (
      <div className="canvas-wrap" style={{ padding: 48, textAlign: "center", color: "#9da3ae" }}>
        Select strategies and click <strong>Run Match</strong> to watch 2D ricochet combat here.
      </div>
    );
  }

  const safeRenderIdx = Math.max(0, Math.min(frameIdx, replay.frames.length - 1));
  const currentFrame = replay.frames[safeRenderIdx];

  return (
    <div>
      <div className="hud-row">
        {replay.participants.map((p) => {
          const live = currentFrame.tanks[p.seat];
          return (
            <div key={p.seat} className={`tank-pill ${live?.alive ? "" : "dead"}`}>
              <span className="color-dot" style={{ background: p.color }} />
              <strong>
                {p.name}
              </strong>
              <span className="badge badge-blue mono">{p.model || "bot"}</span>
              <span className="badge badge-neutral mono">{p.avgTickMs}ms</span>
              {p.kills > 0 && <span className="badge badge-green">{p.kills} kill</span>}
              {p.disqualifiedReason && <span className="badge badge-red">DQ</span>}
            </div>
          );
        })}
        <div className="tank-pill mono">
          Seed #{replay.seed} · Tick {currentFrame.tick}/{replay.totalTicks}
        </div>
      </div>

      <div className="canvas-wrap">
        <canvas ref={canvasRef} className="arena-canvas" />
      </div>

      <div className="playback-bar">
        <button
          className="btn btn-primary btn-sm"
          onClick={() => {
            if (frameIdx >= replay.frames.length - 1) setFrameIdx(0);
            setPlaying((p) => !p);
          }}
        >
          {playing ? "Pause" : frameIdx >= replay.frames.length - 1 ? "Replay" : "Play"}
        </button>

        <input
          type="range"
          min={0}
          max={Math.max(0, replay.frames.length - 1)}
          value={safeRenderIdx}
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

        <label className="row" style={{ gap: 5, fontSize: 12.5, cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={showTrails}
            onChange={(e) => setShowTrails(e.target.checked)}
          />
          Shell Trails
        </label>
      </div>

      {notableEvents.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <div style={{ fontSize: 12, fontWeight: 700, color: "var(--ink-muted)", marginBottom: 6 }}>
            Combat & Fault Feed
          </div>
          <div className="event-feed">
            {notableEvents.map((ev, idx) => {
              if (ev.type === "kill") {
                const killer = replay.participants[ev.killerId]?.name || `Seat ${ev.killerId}`;
                const victim = replay.participants[ev.victimId]?.name || `Seat ${ev.victimId}`;
                return (
                  <div key={idx} className="event-row">
                    <span className="mono" style={{ color: "var(--ink-subtle)" }}>
                      [t={ev.tick}]
                    </span>{" "}
                    {ev.selfKill ? (
                      <strong>{victim} destroyed itself with a reflected shell!</strong>
                    ) : (
                      <span>
                        <strong>{killer}</strong> eliminated <strong>{victim}</strong>
                        {ev.ricochet && (
                          <span className="badge badge-amber" style={{ marginLeft: 6 }}>
                            Ricochet Bank-Shot
                          </span>
                        )}
                      </span>
                    )}
                  </div>
                );
              }
              if (ev.type === "fault") {
                const who = replay.participants[ev.tankId]?.name || `Seat ${ev.tankId}`;
                return (
                  <div key={idx} className="event-row" style={{ color: "var(--red)" }}>
                    <span className="mono">[t={ev.tick}]</span> <strong>{who}</strong> fault: {ev.reason}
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
