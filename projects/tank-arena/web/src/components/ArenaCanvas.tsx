import React, { useEffect, useMemo, useRef, useState } from "react";
import type { MatchEvent, MatchReplay } from "../../../src/shared/types";
import { renderClassicFrame } from "./classicRenderer";

interface Props {
  replay: MatchReplay | null;
}

export const ArenaCanvas: React.FC<Props> = ({ replay }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const modalCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [floatFrame, setFloatFrame] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [speed, setSpeed] = useState(1);
  const [showTrails, setShowTrails] = useState(true);
  const [fullscreenOpen, setFullscreenOpen] = useState(false);

  const frames = replay?.frames || [];

  useEffect(() => {
    setFloatFrame(0);
    setPlaying(Boolean(replay && frames.length > 0));
  }, [replay, frames.length]);

  // Smooth 60 FPS requestAnimationFrame playback loop
  useEffect(() => {
    if (!replay || !playing || frames.length <= 1) return;
    let rafId = 0;
    let lastTs = performance.now();
    const maxFrame = frames.length - 1;

    const tick = (now: number) => {
      const elapsedSec = Math.min(0.1, (now - lastTs) / 1000);
      lastTs = now;
      const deltaFrames = (elapsedSec / replay.rules.dt) * speed;

      setFloatFrame((prev) => {
        const next = prev + deltaFrames;
        if (next >= maxFrame) {
          setPlaying(false);
          return maxFrame;
        }
        return next;
      });
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [replay, playing, speed, frames.length]);

  // Keyboard shortcuts in Fullscreen Cinema Mode
  useEffect(() => {
    if (!fullscreenOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setFullscreenOpen(false);
      } else if (e.key === " ") {
        e.preventDefault();
        setPlaying((p) => {
          if (!p && floatFrame >= frames.length - 1) setFloatFrame(0);
          return !p;
        });
      } else if (e.key === "ArrowRight") {
        setPlaying(false);
        setFloatFrame((f) => Math.min(frames.length - 1, Math.floor(f) + 2));
      } else if (e.key === "ArrowLeft") {
        setPlaying(false);
        setFloatFrame((f) => Math.max(0, Math.floor(f) - 2));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fullscreenOpen, floatFrame, frames.length]);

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

  const killTicks = useMemo(() => {
    if (!replay) return [] as number[];
    const ticks: number[] = [];
    for (const f of replay.frames) {
      for (const ev of f.events) {
        if (ev.type === "kill") ticks.push(f.tick);
      }
    }
    return ticks;
  }, [replay]);

  const paintCanvas = (canvas: HTMLCanvasElement | null) => {
    if (!canvas || !replay || frames.length === 0) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const { width, height } = replay.arena;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.round(width * dpr);
    const targetH = Math.round(height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    ctx.save();
    ctx.scale(dpr, dpr);
    renderClassicFrame(ctx, replay, floatFrame, { showTrails });
    ctx.restore();
  };

  useEffect(() => {
    if (fullscreenOpen) return;
    paintCanvas(canvasRef.current);
  }, [replay, floatFrame, showTrails, fullscreenOpen]);

  useEffect(() => {
    if (!fullscreenOpen) return;
    paintCanvas(modalCanvasRef.current);
  }, [fullscreenOpen, replay, floatFrame, showTrails]);

  if (!replay || frames.length === 0) {
    return (
      <div className="canvas-wrap" style={{ padding: 48, textAlign: "center", color: "#9da3ae" }}>
        Select strategies and click <strong>Run Match</strong> to watch 2D ricochet combat here.
      </div>
    );
  }

  const safeRenderIdx = Math.max(0, Math.min(Math.floor(floatFrame), frames.length - 1));
  const currentFrame = frames[safeRenderIdx];

  const renderPlaybackBar = (dark?: boolean) => (
    <div className={`playback-bar ${dark ? "dark" : ""}`}>
      <button
        className="btn btn-primary btn-sm"
        onClick={() => {
          if (floatFrame >= frames.length - 1) setFloatFrame(0);
          setPlaying((p) => !p);
        }}
      >
        {playing ? "Pause" : floatFrame >= frames.length - 1 ? "Replay" : "Play"}
      </button>

      <div className="scrubber-wrap">
        <input
          type="range"
          min={0}
          max={Math.max(0, frames.length - 1)}
          step={0.1}
          value={floatFrame}
          onChange={(e) => {
            setPlaying(false);
            setFloatFrame(Number(e.target.value));
          }}
        />
        <div className="scrubber-markers">
          {killTicks.map((t, i) => (
            <span
              key={i}
              className="scrubber-dot kill"
              style={{ left: `${(t / Math.max(1, replay.totalTicks)) * 100}%` }}
              title={`KILL @ tick ${t}`}
            />
          ))}
        </div>
      </div>

      <span className="mono" style={{ fontSize: 12, color: dark ? "#c8d0dc" : "var(--ink-muted)" }}>
        {(currentFrame.tick * replay.rules.dt).toFixed(1)}s / {(replay.totalTicks * replay.rules.dt).toFixed(1)}s
      </span>

      <div className="row" style={{ gap: 4 }}>
        {[0.25, 0.5, 1, 2, 4].map((s) => (
          <button
            key={s}
            className={`btn btn-sm ${speed === s ? "btn-secondary" : ""}`}
            onClick={() => setSpeed(s)}
          >
            {s}x
          </button>
        ))}
      </div>

      <label
        className="row"
        style={{ gap: 5, fontSize: 12.5, cursor: "pointer", color: dark ? "#c8d0dc" : undefined }}
      >
        <input
          type="checkbox"
          checked={showTrails}
          onChange={(e) => setShowTrails(e.target.checked)}
        />
        Shell trails
      </label>
    </div>
  );

  return (
    <div>
      <div className="hud-row">
        {replay.participants.map((p) => {
          const live = currentFrame.tanks[p.seat];
          return (
            <div key={p.seat} className={`tank-pill ${live?.alive ? "" : "dead"}`}>
              <span className="color-dot" style={{ background: p.color }} />
              <span className="tank-pill-name" title={p.name}>
                {p.name}
              </span>
              <span className="badge badge-blue mono">{p.model || "bot"}</span>
              <span className="badge badge-neutral mono">{p.avgTickMs}ms</span>
              {(p.stalledTicks ?? 0) > 0 && (
                <span className="badge badge-amber mono" title="Ticks spent coasting while AI was thinking">
                  ⏳ {p.stalledTicks}t stall
                </span>
              )}
              {p.kills > 0 && <span className="badge badge-green">{p.kills} kill</span>}
              {p.disqualifiedReason && (
                <span className="badge badge-red" title={p.disqualifiedReason}>
                  DQ
                </span>
              )}
            </div>
          );
        })}
        <div className="tank-pill mono">
          Seed #{replay.seed} · Tick {currentFrame.tick}/{replay.totalTicks}
        </div>
      </div>

      <div className="row" style={{ marginBottom: 8, justifyContent: "flex-end" }}>
        <button className="btn btn-sm btn-secondary" onClick={() => setFullscreenOpen(true)}>
          ⛶ Fullscreen
        </button>
      </div>

      <div className="canvas-wrap">
        <canvas ref={canvasRef} className="arena-canvas" />
      </div>

      {renderPlaybackBar(false)}

      {notableEvents.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <div style={{ fontSize: 12, fontWeight: 700, color: "var(--ink-muted)", marginBottom: 6 }}>
            Combat &amp; Fault Feed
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
                    {ev.cause === "zone" ? (
                      <strong>{victim} was eliminated outside the safe zone.</strong>
                    ) : ev.selfKill ? (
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

      {/* Fullscreen Cinema Modal (Desktop & Mobile responsive) */}
      {fullscreenOpen && (
        <div className="warroom-backdrop" onClick={() => setFullscreenOpen(false)}>
          <div className="warroom-modal" onClick={(e) => e.stopPropagation()}>
            <div className="warroom-header">
              <div className="row" style={{ gap: 10 }}>
                <strong style={{ fontSize: 15, color: "#f6f3eb" }}>
                  Classic Ricochet · Fullscreen Replay
                </strong>
                <span className="badge badge-neutral mono">
                  Seed #{replay.seed} · {replay.participants.map((p) => p.name).join(" vs ")}
                </span>
              </div>
              <div className="row" style={{ gap: 8 }}>
                <span className="warroom-hotkey-hint">Space Play/Pause · ←/→ Step · Esc Close</span>
                <button className="btn btn-sm" onClick={() => setFullscreenOpen(false)}>
                  ✕ Exit Fullscreen
                </button>
              </div>
            </div>

            <div className="warroom-canvas-box" style={{ padding: 12 }}>
              <canvas ref={modalCanvasRef} className="warroom-canvas" />
            </div>

            <div className="warroom-footer">{renderPlaybackBar(true)}</div>
          </div>
        </div>
      )}
    </div>
  );
};
