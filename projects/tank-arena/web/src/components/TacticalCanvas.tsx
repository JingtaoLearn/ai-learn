import React, { useEffect, useMemo, useRef, useState } from "react";
import type { MatchReplay, TacticalEvent } from "../../../src/shared/types";
import { renderTacticalFrame, type ViewMode } from "./tacticalRenderer";

interface Props {
  replay: MatchReplay | null;
}

const LEGEND_ITEMS: Array<{ label: string; desc: string; swatchStyle: React.CSSProperties }> = [
  {
    label: "Red vision",
    desc: "Seen by Red now: 360 px in line of sight",
    swatchStyle: { background: "rgba(228, 108, 72, 0.38)", border: "1px solid rgba(228, 108, 72, 0.85)" }
  },
  {
    label: "Blue vision",
    desc: "Seen by Blue now: 360 px in line of sight",
    swatchStyle: { background: "rgba(64, 168, 224, 0.38)", border: "1px solid rgba(64, 168, 224, 0.85)" }
  },
  {
    label: "Shared vision",
    desc: "Seen by both",
    swatchStyle: { background: "rgba(196, 148, 255, 0.42)", border: "1px solid rgba(196, 148, 255, 0.9)" }
  },
  {
    label: "Fog of war",
    desc: "Unexplored",
    swatchStyle: { background: "#070a10", border: "1px solid #3a4556" }
  },
  {
    label: "Map memory",
    desc: "Explored 90 px cells",
    swatchStyle: { background: "rgba(35, 45, 58, 0.85)", border: "1px solid #6b7d94" }
  },
  {
    label: "Bushes",
    desc: "Hidden beyond 180 px until firing",
    swatchStyle: { background: "rgba(74, 168, 92, 0.5)", border: "1px dashed #80e090", borderRadius: "50%" }
  },
  {
    label: "Ammo depot",
    desc: "1 shell per 1.5s stopped",
    swatchStyle: { background: "rgba(235, 179, 52, 0.45)", border: "1px dashed #ffd86b", borderRadius: "50%" }
  },
  {
    label: "Wreck smoke",
    desc: "Blocks vision for 10s",
    swatchStyle: { background: "radial-gradient(circle, #ff8a2a 15%, #464448 75%)", borderRadius: "50%" }
  },
  {
    label: "Gold bar: front armor",
    desc: "Damage: front 1, side 2, rear 3",
    swatchStyle: { background: "#ffe596", border: "1px solid #101216" }
  },
  {
    label: "Sound / zone",
    desc: "Ping / safe zone edge",
    swatchStyle: { background: "linear-gradient(135deg, #ffc648 50%, #ff564a 50%)", borderRadius: "50%" }
  }
];

const LegendStrip: React.FC<{ dark?: boolean }> = ({ dark }) => (
  <div className={`tactical-legend ${dark ? "dark" : ""}`}>
    {LEGEND_ITEMS.map((item) => (
      <div key={item.label} className="legend-chip" title={item.desc}>
        <span className="legend-swatch" style={item.swatchStyle} />
        <span>
          <strong>{item.label}</strong>
          <small> {item.desc}</small>
        </span>
      </div>
    ))}
  </div>
);

export const TacticalCanvas: React.FC<Props> = ({ replay }) => {
  const mainCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const modalGodRef = useRef<HTMLCanvasElement | null>(null);
  const modalTeam0Ref = useRef<HTMLCanvasElement | null>(null);
  const modalTeam1Ref = useRef<HTMLCanvasElement | null>(null);

  const [floatFrame, setFloatFrame] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [speed, setSpeed] = useState(1);
  const [viewMode, setViewMode] = useState<ViewMode>("god");
  const [showVisionOverlay, setShowVisionOverlay] = useState(true);
  const [fullscreenOpen, setFullscreenOpen] = useState(false);
  const [warRoomLayout, setWarRoomLayout] = useState<"focus" | "columns">("focus");
  const [showMobileLegend, setShowMobileLegend] = useState(false);

  const frames = replay?.tacticalFrames || [];
  const arena = replay?.tacticalArena;
  const rules = replay?.tacticalRules;

  useEffect(() => {
    setFloatFrame(0);
    setPlaying(Boolean(replay && frames.length > 0));
  }, [replay, frames.length]);

  // Smooth 60 FPS requestAnimationFrame playback loop
  useEffect(() => {
    if (!replay || !rules || !playing || frames.length <= 1) return;
    let rafId = 0;
    let lastTs = performance.now();
    const maxFrame = frames.length - 1;

    const tick = (now: number) => {
      const elapsedSec = Math.min(0.1, (now - lastTs) / 1000);
      lastTs = now;
      const deltaFrames = (elapsedSec / rules.dt) * speed;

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
  }, [replay, rules, playing, speed, frames.length]);

  // Keyboard shortcuts inside Fullscreen Multi-View War Room (ESC, Space, Left/Right)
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
    const out: TacticalEvent[] = [];
    for (const f of frames) {
      for (const ev of f.events) {
        if (ev.type === "kill" || ev.type === "ram" || ev.type === "hit" || ev.type === "reload" || ev.type === "fault") {
          out.push(ev);
        }
      }
    }
    return out;
  }, [frames]);

  // Timeline event tick markers for scrubber bar
  const keyTicks = useMemo(() => {
    const markers: Array<{ tick: number; kind: "kill" | "ram" }> = [];
    for (const f of frames) {
      for (const ev of f.events) {
        if (ev.type === "kill" || ev.type === "ram") {
          markers.push({ tick: f.tick, kind: ev.type });
        }
      }
    }
    return markers;
  }, [frames]);

  const paintCanvas = (
    canvas: HTMLCanvasElement | null,
    mode: ViewMode,
    compact = false
  ) => {
    if (!canvas || !replay || !arena || frames.length === 0) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.round(arena.width * dpr);
    const targetH = Math.round(arena.height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    ctx.save();
    ctx.scale(dpr, dpr);
    renderTacticalFrame(ctx, replay, floatFrame, {
      viewMode: mode,
      showGodVisionOverlay: showVisionOverlay,
      compact
    });
    ctx.restore();
  };

  // Paint main inline canvas (pause while fullscreen modal covers it to save mobile GPU)
  useEffect(() => {
    if (fullscreenOpen) return;
    paintCanvas(mainCanvasRef.current, viewMode, false);
  }, [replay, floatFrame, viewMode, showVisionOverlay, fullscreenOpen]);

  // Paint all 3 synchronized panes when Fullscreen Multi-View War Room is open!
  useEffect(() => {
    if (!fullscreenOpen) return;
    paintCanvas(modalGodRef.current, "god", false);
    paintCanvas(modalTeam0Ref.current, "team0", true);
    paintCanvas(modalTeam1Ref.current, "team1", true);
  }, [fullscreenOpen, replay, floatFrame, showVisionOverlay]);

  if (!replay || !arena || !rules || frames.length === 0) {
    return (
      <div className="canvas-wrap" style={{ padding: 48, textAlign: "center", color: "#9da3ae" }}>
        Select two 2v2 Tactical Fog squads and click <strong>Launch 2v2 Tactical Match</strong> to watch unknown-map
        exploration, bushes, ammo depots, ramming, wreck smoke, and ricochet combat.
      </div>
    );
  }

  const safeIdx = Math.max(0, Math.min(Math.floor(floatFrame), frames.length - 1));
  const cur = frames[safeIdx];
  const exploredPct0 = Math.round((cur.exploredCells[0].length / (arena.cols * arena.rows)) * 100);
  const exploredPct1 = Math.round((cur.exploredCells[1].length / (arena.cols * arena.rows)) * 100);
  const redName = replay.participants[0]?.name || "Red Squad";
  const blueName = replay.participants[1]?.name || "Blue Squad";

  const renderPlaybackControls = (dark?: boolean) => (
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
          {keyTicks.map((m, i) => (
            <span
              key={i}
              className={`scrubber-dot ${m.kind}`}
              style={{ left: `${(m.tick / Math.max(1, replay.totalTicks)) * 100}%` }}
              title={`${m.kind.toUpperCase()} @ tick ${m.tick}`}
            />
          ))}
        </div>
      </div>

      <span className="mono" style={{ fontSize: 12, color: dark ? "#c8d0dc" : "var(--ink-muted)" }}>
        {(cur.tick * rules.dt).toFixed(1)}s / {(replay.totalTicks * rules.dt).toFixed(1)}s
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
    </div>
  );

  return (
    <div>
      <div className="hud-row">
        {replay.participants.map((p) => {
          const squadTanks = cur.tanks.filter((t) => t.team === p.seat);
          const aliveCnt = squadTanks.filter((t) => t.alive).length;
          const totalHp = squadTanks.reduce((a, t) => a + t.hp, 0);
          const totalAmmo = squadTanks.reduce((a, t) => a + t.ammo, 0);
          const expPct = p.seat === 0 ? exploredPct0 : exploredPct1;
          return (
            <div key={p.seat} className={`tank-pill ${aliveCnt === 0 ? "dead" : ""}`}>
              <span className="color-dot" style={{ background: p.color }} />
              <span className="tank-pill-name" title={p.name}>
                {p.name}
              </span>
              <span className="badge badge-green mono">
                {aliveCnt}/2 · {totalHp} HP
              </span>
              <span className="badge badge-amber mono">Ammo {totalAmmo}</span>
              <span className="badge badge-blue mono">Explored {expPct}%</span>
              <span className="badge badge-neutral mono">{p.avgTickMs}ms</span>
              {(p.stalledTicks ?? 0) > 0 && (
                <span className="badge badge-amber mono" title="Ticks spent coasting while AI was thinking">
                  ⏳ {p.stalledTicks}t
                </span>
              )}
              {p.disqualifiedReason && (
                <span className="badge badge-red" title={p.disqualifiedReason}>
                  DQ
                </span>
              )}
            </div>
          );
        })}
        <div className="tank-pill mono">Seed #{replay.seed}</div>
      </div>

      <div className="row" style={{ marginBottom: 8, justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
        <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
          <span style={{ fontSize: 12.5, fontWeight: 700, color: "var(--ink-muted)" }}>View:</span>
          <button
            className={`btn btn-sm ${viewMode === "god" ? "btn-primary" : ""}`}
            onClick={() => setViewMode("god")}
          >
            Full Map
          </button>
          <button
            className={`btn btn-sm ${viewMode === "team0" ? "btn-primary" : ""}`}
            onClick={() => setViewMode("team0")}
          >
            Red Team ({exploredPct0}%)
          </button>
          <button
            className={`btn btn-sm ${viewMode === "team1" ? "btn-primary" : ""}`}
            onClick={() => setViewMode("team1")}
          >
            Blue Team ({exploredPct1}%)
          </button>
          {viewMode === "god" && (
            <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12, cursor: "pointer", marginLeft: 4 }}>
              <input
                type="checkbox"
                checked={showVisionOverlay}
                onChange={(e) => setShowVisionOverlay(e.target.checked)}
              />
              Show team vision
            </label>
          )}
        </div>

        <button className="btn btn-sm btn-secondary" onClick={() => setFullscreenOpen(true)}>
          ⛶ Fullscreen Multi-View
        </button>
      </div>

      <div className="canvas-wrap">
        <canvas ref={mainCanvasRef} className="arena-canvas" />
      </div>

      {renderPlaybackControls(false)}

      <LegendStrip />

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
              if (ev.type === "reload") {
                return (
                  <div key={idx} className="event-row">
                    <span className="mono">[t={ev.tick}]</span>{" "}
                    <span className="badge badge-amber">RESUPPLY</span> Tank #{ev.tankId} reloaded → {ev.ammo} shells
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

      {/* Fullscreen Synchronized 3-View War Room Modal */}
      {fullscreenOpen && (
        <div className="warroom-backdrop" onClick={() => setFullscreenOpen(false)}>
          <div className="warroom-modal" onClick={(e) => e.stopPropagation()}>
            <div className="warroom-header">
              <div className="row" style={{ gap: 10 }}>
                <strong style={{ fontSize: 15, color: "#f6f3eb" }}>
                  Tactical Fog 2v2 · Synchronized Multi-View
                </strong>
                <span className="badge badge-neutral mono">
                  Seed #{replay.seed} · {redName} vs {blueName}
                </span>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12, color: "#c9d2de", cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={showVisionOverlay}
                    onChange={(e) => setShowVisionOverlay(e.target.checked)}
                  />
                  Show team vision on full map
                </label>
              </div>
              <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                <div className="row warroom-layout-switch" style={{ gap: 4 }}>
                  <button
                    className={`btn btn-sm ${warRoomLayout === "focus" ? "btn-primary" : ""}`}
                    onClick={() => setWarRoomLayout("focus")}
                  >
                    1+2 Focus
                  </button>
                  <button
                    className={`btn btn-sm ${warRoomLayout === "columns" ? "btn-primary" : ""}`}
                    onClick={() => setWarRoomLayout("columns")}
                  >
                    Three Columns
                  </button>
                </div>
                <button
                  className="btn btn-sm mobile-legend-btn"
                  onClick={() => setShowMobileLegend((v) => !v)}
                >
                  {showMobileLegend ? "Hide Legend" : "Show Legend"}
                </button>
                <span className="warroom-hotkey-hint">Space Play/Pause · ←/→ Step · Esc Close</span>
                <button className="btn btn-sm" onClick={() => setFullscreenOpen(false)}>
                  ✕ Exit Fullscreen
                </button>
              </div>
            </div>

            <div className={`warroom-grid ${warRoomLayout === "columns" ? "layout-columns" : ""}`}>
              <div className="warroom-pane warroom-pane-main">
                <div className="warroom-pane-title">
                  <span>🌐 Full Map</span>
                  <span className="mono">
                    t={(cur.tick * rules.dt).toFixed(1)}s
                  </span>
                </div>
                <div className="warroom-canvas-box">
                  <canvas ref={modalGodRef} className="warroom-canvas" />
                </div>
              </div>

              <div className="warroom-side-stack">
                <div className="warroom-pane">
                  <div className="warroom-pane-title" style={{ borderLeft: "3px solid #e27d5a" }}>
                    <span title={`Red team vision · ${redName}`}>🔴 Red Team · {redName}</span>
                    <span className="mono">Explored {exploredPct0}%</span>
                  </div>
                  <div className="warroom-canvas-box">
                    <canvas ref={modalTeam0Ref} className="warroom-canvas" />
                  </div>
                </div>

                <div className="warroom-pane">
                  <div className="warroom-pane-title" style={{ borderLeft: "3px solid #4b9ec9" }}>
                    <span title={`Blue team vision · ${blueName}`}>🔵 Blue Team · {blueName}</span>
                    <span className="mono">Explored {exploredPct1}%</span>
                  </div>
                  <div className="warroom-canvas-box">
                    <canvas ref={modalTeam1Ref} className="warroom-canvas" />
                  </div>
                </div>
              </div>
            </div>

            <div className="warroom-footer">
              {renderPlaybackControls(true)}
              <div className={`warroom-legend-wrap ${showMobileLegend ? "mobile-open" : ""}`}>
                <LegendStrip dark />
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
