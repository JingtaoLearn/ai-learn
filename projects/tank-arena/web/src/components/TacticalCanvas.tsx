import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MatchReplay, TacticalEvent, TacticalRules } from "../../../src/shared/types";
import { shortStrategyName } from "../format";
import { planKillCam, tacticalKillMoments, type KillMoment } from "../replay/killCam";
import { uiScale, type KillLine, type ReplayCamera } from "../replay/overlay";
import { replayIntegrity } from "../replay/result";
import { tacticalCues } from "../replay/soundCues";
import { stallLookup } from "../replay/stalls";
import { sightOf, teamKnowsEvent, teamOfTanks } from "../replay/tacticalSight";
import { useFullscreenKeys } from "../replay/useFullscreenKeys";
import { cameraFor, useReplayViewing } from "../replay/useReplayViewing";
import { ViewingToggles } from "../replay/ViewingToggles";
import { renderTacticalFrame, type ViewMode } from "./tacticalRenderer";

interface Props {
  replay: MatchReplay | null;
}

const SPEEDS = [0.25, 0.5, 1, 2, 4];
const FEED_ROWS = 60;
const TEAM_NAME = ["Red", "Blue"];
const TEAM_COLOR = ["#e27d5a", "#4b9ec9"];
const STALL_TITLE =
  "Whole match: ticks this squad coasted on its last drive and turn, unable to fire or turn turrets, while its AI " +
  "was still computing (includes the 10-tick restart after a timeout).";
const MS_TITLE = "Whole match: average normalized CPU per decision (the first call counts 0.35).";

function legendItems(r: TacticalRules, cellSize: number): Array<{ label: string; desc: string; swatchStyle: React.CSSProperties }> {
  return [
    {
      label: "Red vision",
      desc: `Seen by Red now: ${r.visionRadius} px in line of sight`,
      swatchStyle: { background: "rgba(228, 108, 72, 0.38)", border: "1px solid rgba(228, 108, 72, 0.85)" }
    },
    {
      label: "Blue vision",
      desc: `Seen by Blue now: ${r.visionRadius} px in line of sight`,
      swatchStyle: { background: "rgba(64, 168, 224, 0.38)", border: "1px solid rgba(64, 168, 224, 0.85)" }
    },
    {
      label: "Shared vision",
      desc: "Seen by both",
      swatchStyle: { background: "rgba(196, 148, 255, 0.42)", border: "1px solid rgba(196, 148, 255, 0.9)" }
    },
    { label: "Fog of war", desc: "Unexplored", swatchStyle: { background: "#070a10", border: "1px solid #3a4556" } },
    {
      label: "Map memory",
      desc: `Explored ${cellSize} px cells`,
      swatchStyle: { background: "rgba(35, 45, 58, 0.85)", border: "1px solid #6b7d94" }
    },
    {
      label: "Bushes",
      desc: `Hidden beyond ${r.visionRadius * r.bushSpotFactor} px; firing reveals any tank to ${r.muzzleRevealRadius} px for ${r.muzzleRevealSeconds}s`,
      swatchStyle: { background: "rgba(74, 168, 92, 0.5)", border: "1px dashed #80e090", borderRadius: "50%" }
    },
    {
      label: "Ammo depot",
      desc: `1 shell per ${r.reloadSecondsPerShell}s stopped`,
      swatchStyle: { background: "rgba(235, 179, 52, 0.45)", border: "1px dashed #ffd86b", borderRadius: "50%" }
    },
    {
      label: "Wreck smoke",
      desc: `Blocks vision for ${r.wreckSmokeDuration}s`,
      swatchStyle: { background: "radial-gradient(circle, #ff8a2a 15%, #464448 75%)", borderRadius: "50%" }
    },
    {
      label: "Gold bar: front armor",
      desc: "Shell: front 1, side 2, rear 3, +1 after a bounce · Ram: front 1, else 2 · never more than the HP left",
      swatchStyle: { background: "#ffe596", border: "1px solid #101216" }
    },
    {
      label: "Sound / zone",
      desc: "Heard ping / safe zone edge; outside loses 1 HP per 1.5s",
      swatchStyle: { background: "linear-gradient(135deg, #ffc648 50%, #ff564a 50%)", borderRadius: "50%" }
    },
    {
      label: "AI thinking",
      desc: "Coasting on its last drive and turn, cannot fire",
      swatchStyle: { background: "#f2c14e", border: "1px solid #101216", borderRadius: "4px" }
    }
  ];
}

const LegendStrip: React.FC<{ rules: TacticalRules; cellSize: number; dark?: boolean }> = ({ rules, cellSize, dark }) => (
  <div className={`tactical-legend ${dark ? "dark" : ""}`}>
    {legendItems(rules, cellSize).map((item) => (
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

  const [viewMode, setViewMode] = useState<ViewMode>("god");
  const [showVisionOverlay, setShowVisionOverlay] = useState(true);
  const [fullscreenOpen, setFullscreenOpen] = useState(false);
  const [warRoomLayout, setWarRoomLayout] = useState<"focus" | "columns">("focus");
  const [showMobileLegend, setShowMobileLegend] = useState(false);

  const frames = replay?.tacticalFrames || [];
  const arena = replay?.tacticalArena;
  const rules = replay?.tacticalRules;
  const dt = rules?.dt ?? 0.05;
  const world = arena ?? { width: 1080, height: 720 };
  // Sound and kill cam follow the main view; the fullscreen war room leads with the full map.
  const perspective: number | null = fullscreenOpen || viewMode === "god" ? null : viewMode === "team0" ? 0 : 1;

  const sight = useMemo(() => (replay ? sightOf(replay) : null), [replay]);
  const teamOf = useMemo(() => (replay ? teamOfTanks(replay) : new Map<number, number>()), [replay]);
  const knows = useCallback(
    (fi: number, ev: TacticalEvent) =>
      perspective === null || (sight !== null && teamKnowsEvent(sight, frames, fi, ev, perspective, teamOf)),
    [perspective, sight, frames, teamOf]
  );
  const shots = useMemo(
    () => (replay ? planKillCam(tacticalKillMoments(replay, perspective, knows), world, dt) : []),
    [replay, perspective, knows, world, dt]
  );
  const stalls = useMemo(() => (replay ? stallLookup(replay) : null), [replay]);
  const integrity = useMemo(() => (replay ? replayIntegrity(replay) : null), [replay]);
  // Events for the feed, and each disqualified tank with the frame its squad was removed in.
  const { feed, dqTanks } = useMemo(() => {
    const list: Array<{ id: number; frame: number; ev: TacticalEvent }> = [];
    const dq = new Map<number, number>();
    frames.forEach((f, frame) => {
      for (const ev of f.events) {
        if (ev.type === "fire" || ev.type === "bounce") continue;
        list.push({ id: list.length, frame, ev });
        if (ev.type === "fault" && ev.disqualified) {
          const before = frame > 0 ? frames[frame - 1] : null;
          for (const t of (before ?? f).tanks) {
            if (t.team === ev.team && (!before || t.alive) && !dq.has(t.id)) dq.set(t.id, frame);
          }
        }
      }
    });
    return { feed: list, dqTanks: dq };
  }, [frames]);

  const view = useReplayViewing(replay, {
    frameCount: frames.length,
    dt,
    worldWidth: world.width,
    shots,
    cues: (from, to) => (replay ? tacticalCues(replay, from, to, perspective, knows) : [])
  });
  const { clock } = view;

  useFullscreenKeys(fullscreenOpen, (key) => {
    if (key === "Escape") setFullscreenOpen(false);
    else if (key === " ") view.togglePlay();
    else clock.seek(key === "ArrowRight" ? Math.floor(clock.time) + 1 : Math.ceil(clock.time) - 1);
  });

  const tankSide = (id: number) => {
    const team = teamOf.get(id) ?? 0;
    return {
      name: `${shortStrategyName(replay?.participants[team]?.name || TEAM_NAME[team], 16)} T${id}`,
      color: replay?.participants[team]?.color || TEAM_COLOR[team]
    };
  };
  const lineFor = (k: KillMoment): KillLine => ({
    killer: k.killer !== null && k.killer !== k.victim ? tankSide(k.killer) : null,
    victim: tankSide(k.victim),
    tag: k.tag
  });
  const camera = cameraFor(world, view.killCam, clock.speed, clock.time, lineFor);

  const paint = (canvas: HTMLCanvasElement | null, mode: ViewMode, compact: boolean, cam: ReplayCamera | null) => {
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
    renderTacticalFrame(ctx, replay, clock.time, {
      viewMode: mode,
      showGodVisionOverlay: showVisionOverlay,
      compact,
      camera: cam,
      ui: uiScale(canvas, arena.width),
      coasting: (team) => stalls?.coasting(team, Math.floor(clock.time)) ?? false,
      dqTanks
    });
    ctx.restore();
  };

  // Repaint after every render; the inline canvas pauses while the fullscreen panes cover it.
  useEffect(() => {
    if (fullscreenOpen) {
      paint(modalGodRef.current, "god", false, camera);
      paint(modalTeam0Ref.current, "team0", true, null);
      paint(modalTeam1Ref.current, "team1", true, null);
    } else {
      paint(mainCanvasRef.current, viewMode, false, camera);
    }
  });

  if (!replay || !arena || !rules || frames.length === 0) {
    return (
      <div className="canvas-wrap" style={{ padding: 48, textAlign: "center", color: "#9da3ae" }}>
        Select two 2v2 Tactical Fog squads and click <strong>Launch 2v2 Tactical Match</strong> to watch unknown-map
        exploration, bushes, ammo depots, ramming, wreck smoke, and ricochet combat.
      </div>
    );
  }

  const idx = Math.max(0, Math.min(Math.floor(clock.time), frames.length - 1));
  const cur = frames[idx];
  const exploredPct0 = Math.round((cur.exploredCells[0].length / (arena.cols * arena.rows)) * 100);
  const exploredPct1 = Math.round((cur.exploredCells[1].length / (arena.cols * arena.rows)) * 100);
  const redName = replay.participants[0]?.name || "Red Squad";
  const blueName = replay.participants[1]?.name || "Blue Squad";
  const atEnd = !clock.playing && clock.time >= clock.lastFrame;
  const seconds = (frame: number) => `${(frames[frame].tick * dt).toFixed(1)}s`;
  const pastFeed = feed.filter((e) => e.frame <= idx);
  const shownFeed = pastFeed.slice(-FEED_ROWS).reverse();
  const keyTicks = feed.filter((e) => e.ev.type === "kill" || e.ev.type === "ram");

  const renderPlaybackControls = (dark?: boolean) => (
    <div className={`playback-bar ${dark ? "dark" : ""}`}>
      <button className="btn btn-primary btn-sm" onClick={view.togglePlay}>
        {clock.playing ? "Pause" : atEnd ? "Replay" : "Play"}
      </button>

      <div className="scrubber-wrap">
        <input
          type="range"
          aria-label="Replay position"
          min={0}
          max={clock.lastFrame}
          step={0.1}
          value={Math.min(clock.time, clock.lastFrame)}
          onChange={(e) => clock.seek(Number(e.target.value))}
        />
        <div className="scrubber-markers">
          {keyTicks.map((m) => (
            <span
              key={m.id}
              className={`scrubber-dot ${m.ev.type}`}
              style={{ left: `${(m.frame / Math.max(1, clock.lastFrame)) * 100}%` }}
              title={`${m.ev.type === "kill" ? "Kill" : "Ram"} at ${seconds(m.frame)}`}
            />
          ))}
        </div>
      </div>

      <span className="mono" style={{ fontSize: 12, color: dark ? "#c8d0dc" : "var(--ink-muted)" }}>
        {(cur.tick * dt).toFixed(1)}s / {(replay.totalTicks * dt).toFixed(1)}s
      </span>

      <div className="row" style={{ gap: 4 }}>
        {SPEEDS.map((s) => (
          <button key={s} className={`btn btn-sm ${clock.speed === s ? "btn-secondary" : ""}`} onClick={() => clock.setSpeed(s)}>
            {s}x
          </button>
        ))}
      </div>
      <ViewingToggles prefs={view.prefs} onChange={view.setPrefs} />
    </div>
  );

  return (
    <div>
      {integrity && <div className="alert alert-warn" style={{ marginBottom: 8 }}>{integrity}</div>}
      <div className="hud-row">
        {replay.participants.map((p) => {
          const squad = cur.tanks.filter((t) => t.team === p.seat);
          const alive = squad.filter((t) => t.alive);
          const disqualified = squad.some((t) => (dqTanks.get(t.id) ?? Infinity) <= idx);
          const coasting = alive.length > 0 && (stalls?.coasting(p.seat, idx) ?? false);
          const expPct = p.seat === 0 ? exploredPct0 : exploredPct1;
          return (
            <div key={p.seat} className={`tank-pill ${alive.length === 0 ? "dead" : ""}`}>
              <span className="color-dot" style={{ background: p.color }} />
              <span className="tank-pill-name" title={p.name}>
                {p.name}
              </span>
              <span className="badge badge-green mono">
                {alive.length}/{squad.length} · {alive.reduce((a, t) => a + t.hp, 0)} HP
              </span>
              <span className="badge badge-amber mono">Ammo {alive.reduce((a, t) => a + t.ammo, 0)}</span>
              <span className="badge badge-blue mono">Explored {expPct}%</span>
              <span className="badge badge-neutral mono" title={MS_TITLE}>{p.avgTickMs}ms</span>
              {(p.stalledTicks ?? 0) > 0 && (
                <span
                  className="badge badge-amber mono"
                  title={stalls?.recorded ? STALL_TITLE : `${STALL_TITLE} This older replay did not record which ticks.`}
                >
                  ⏳ {p.stalledTicks}t stall
                </span>
              )}
              {coasting && (
                <span className="badge badge-amber thinking-badge" title="Coasting now: its AI has not answered yet">
                  thinking…
                </span>
              )}
              {disqualified && (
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
          <button className={`btn btn-sm ${viewMode === "god" ? "btn-primary" : ""}`} onClick={() => setViewMode("god")}>
            Full Map
          </button>
          <button className={`btn btn-sm ${viewMode === "team0" ? "btn-primary" : ""}`} onClick={() => setViewMode("team0")}>
            Red Team ({exploredPct0}%)
          </button>
          <button className={`btn btn-sm ${viewMode === "team1" ? "btn-primary" : ""}`} onClick={() => setViewMode("team1")}>
            Blue Team ({exploredPct1}%)
          </button>
          {viewMode === "god" && (
            <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12, cursor: "pointer", marginLeft: 4 }}>
              <input type="checkbox" checked={showVisionOverlay} onChange={(e) => setShowVisionOverlay(e.target.checked)} />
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

      <LegendStrip rules={rules} cellSize={arena.cellSize} />

      {shownFeed.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <div style={{ fontSize: 12, fontWeight: 700, color: "var(--ink-muted)", marginBottom: 6 }}>
            Tactical Combat Feed · {pastFeed.length > FEED_ROWS ? `latest ${FEED_ROWS} of ${pastFeed.length}` : pastFeed.length} so far, newest
            first, click to jump
          </div>
          <div className="event-feed">
            {shownFeed.map(({ id, frame, ev }) => (
              <button
                type="button"
                key={id}
                className="event-row event-row-button"
                style={ev.type === "fault" ? { color: "var(--red)" } : undefined}
                onClick={() => clock.seek(frame)}
              >
                <span className="mono">[{seconds(frame)}]</span> <TacticalFeedText replay={replay} ev={ev} teamOf={teamOf} />
              </button>
            ))}
          </div>
        </div>
      )}

      {fullscreenOpen && (
        <div className="warroom-backdrop" onClick={() => setFullscreenOpen(false)}>
          <div className="warroom-modal" onClick={(e) => e.stopPropagation()}>
            <div className="warroom-header">
              <div className="row" style={{ gap: 10 }}>
                <strong style={{ fontSize: 15, color: "#f6f3eb" }}>Tactical Fog 2v2 · Synchronized Multi-View</strong>
                <span className="badge badge-neutral mono">
                  Seed #{replay.seed} · {redName} vs {blueName}
                </span>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12, color: "#c9d2de", cursor: "pointer" }}>
                  <input type="checkbox" checked={showVisionOverlay} onChange={(e) => setShowVisionOverlay(e.target.checked)} />
                  Show team vision on full map
                </label>
              </div>
              <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                <div className="row warroom-layout-switch" style={{ gap: 4 }}>
                  <button className={`btn btn-sm ${warRoomLayout === "focus" ? "btn-primary" : ""}`} onClick={() => setWarRoomLayout("focus")}>
                    1+2 Focus
                  </button>
                  <button
                    className={`btn btn-sm ${warRoomLayout === "columns" ? "btn-primary" : ""}`}
                    onClick={() => setWarRoomLayout("columns")}
                  >
                    Three Columns
                  </button>
                </div>
                <button className="btn btn-sm mobile-legend-btn" onClick={() => setShowMobileLegend((v) => !v)}>
                  {showMobileLegend ? "Hide Legend" : "Show Legend"}
                </button>
                <span className="warroom-hotkey-hint">Space Play/Pause · ←/→ 1 tick · Esc Close</span>
                <button className="btn btn-sm" onClick={() => setFullscreenOpen(false)}>
                  ✕ Exit Fullscreen
                </button>
              </div>
            </div>

            <div className={`warroom-grid ${warRoomLayout === "columns" ? "layout-columns" : ""}`}>
              <div className="warroom-pane warroom-pane-main">
                <div className="warroom-pane-title">
                  <span>🌐 Full Map</span>
                  <span className="mono">t={(cur.tick * dt).toFixed(1)}s</span>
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
                <LegendStrip rules={rules} cellSize={arena.cellSize} dark />
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

const TacticalFeedText: React.FC<{ replay: MatchReplay; ev: TacticalEvent; teamOf: Map<number, number> }> = ({ replay, ev, teamOf }) => {
  const tank = (id: number) => {
    const team = teamOf.get(id) ?? 0;
    return <strong style={{ color: replay.participants[team]?.color || TEAM_COLOR[team] }}>{TEAM_NAME[team]} T{id}</strong>;
  };
  switch (ev.type) {
    case "hit":
      return (
        <span>
          {tank(ev.shooterId)} hit {tank(ev.victimId)}{" "}
          <span className="badge badge-neutral mono">
            {ev.arc.toUpperCase()} -{ev.damage}HP
          </span>
          {ev.ricochet && <span className="badge badge-amber" style={{ marginLeft: 5 }}>Ricochet +1</span>}
          {ev.friendlyFire && <span className="badge badge-red" style={{ marginLeft: 5 }}>Friendly Fire</span>}
        </span>
      );
    case "ram":
      return (
        <span>
          <span className="badge badge-blue">RAM</span> {tank(ev.tankA)} ({ev.arcA} -{ev.dmgA}HP) ↔ {tank(ev.tankB)} ({ev.arcB} -{ev.dmgB}HP)
        </span>
      );
    case "reload":
      return (
        <span>
          <span className="badge badge-amber">RESUPPLY</span> {tank(ev.tankId)} reloaded → {ev.ammo} shells
        </span>
      );
    case "zone_burn":
      return (
        <span>
          <span className="badge badge-red">ZONE</span> {tank(ev.tankId)} burned outside the safe zone → {ev.hp} HP
        </span>
      );
    case "kill": {
      const how = ev.cause === "zone" ? (
        " outside the safe zone"
      ) : ev.selfKill ? (
        " by its own shell"
      ) : ev.killerId !== null ? (
        <> by {tank(ev.killerId)}{ev.cause === "ram" ? "'s ram" : ""}</>
      ) : null;
      return (
        <span>
          {tank(ev.victimId)} <strong>destroyed</strong>
          {how}
          {ev.selfKill && <span className="badge badge-red" style={{ marginLeft: 5 }}>Self-Kill</span>}
          {ev.friendlyFire && <span className="badge badge-red" style={{ marginLeft: 5 }}>Team Kill · no credit</span>}
          {!ev.selfKill && !ev.friendlyFire && ev.ricochet && (
            <span className="badge badge-amber" style={{ marginLeft: 5 }}>Bank-Shot Kill</span>
          )}
        </span>
      );
    }
    case "fault":
      return (
        <span>
          <strong>{TEAM_NAME[ev.team]} squad</strong> fault: {ev.reason}
          {ev.disqualified && <span className="badge badge-red" style={{ marginLeft: 5 }}>Disqualified · whole squad out</span>}
        </span>
      );
    default:
      return null;
  }
};
