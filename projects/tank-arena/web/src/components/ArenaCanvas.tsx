import React, { useEffect, useMemo, useRef, useState } from "react";
import type { MatchEvent, MatchReplay } from "../../../src/shared/types";
import { shortStrategyName } from "../format";
import { classicKillMoments, planKillCam, type KillMoment } from "../replay/killCam";
import { uiScale, type KillLine } from "../replay/overlay";
import { replayIntegrity } from "../replay/result";
import { classicCues } from "../replay/soundCues";
import { stallLookup } from "../replay/stalls";
import { useFullscreenKeys } from "../replay/useFullscreenKeys";
import { cameraFor, useReplayViewing } from "../replay/useReplayViewing";
import { ViewingToggles } from "../replay/ViewingToggles";
import { renderClassicFrame } from "./classicRenderer";

interface Props {
  replay: MatchReplay | null;
}

const SPEEDS = [0.25, 0.5, 1, 2, 4];
const STALL_TITLE =
  "Whole match: ticks this tank coasted on its last drive and turn, unable to fire, while its AI was still " +
  "computing (includes the 10-tick restart after a timeout).";
const MS_TITLE = "Whole match: average normalized CPU per decision (the first call counts 0.35).";

export const ArenaCanvas: React.FC<Props> = ({ replay }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const modalCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [showTrails, setShowTrails] = useState(true);
  const [fullscreenOpen, setFullscreenOpen] = useState(false);

  const frames = replay?.frames || [];
  const dt = replay?.rules.dt ?? 0.05;
  const world = replay?.arena ?? { width: 900, height: 630 };

  const shots = useMemo(() => (replay ? planKillCam(classicKillMoments(replay), replay.arena, dt) : []), [replay, dt]);
  const stalls = useMemo(() => (replay ? stallLookup(replay) : null), [replay]);
  const integrity = useMemo(() => (replay ? replayIntegrity(replay) : null), [replay]);
  // Credited kills and disqualifications per seat by frame, so the HUD and feed follow the playback.
  const { killFrames, dqFrames, feed } = useMemo(() => {
    const kills = new Map<number, number[]>();
    const dq = new Map<number, number>();
    const list: Array<{ id: number; frame: number; ev: MatchEvent }> = [];
    frames.forEach((f, frame) => {
      for (const ev of f.events) {
        if (ev.type === "kill") {
          list.push({ id: list.length, frame, ev });
          if (ev.cause !== "zone" && !ev.selfKill) kills.set(ev.killerId, [...(kills.get(ev.killerId) ?? []), frame]);
        } else if (ev.type === "fault") {
          list.push({ id: list.length, frame, ev });
          if (ev.disqualified && !dq.has(ev.tankId)) dq.set(ev.tankId, frame);
        }
      }
    });
    return { killFrames: kills, dqFrames: dq, feed: list };
  }, [frames]);

  const view = useReplayViewing(replay, {
    frameCount: frames.length,
    dt,
    worldWidth: world.width,
    shots,
    cues: (from, to) => (replay ? classicCues(replay, from, to) : [])
  });
  const { clock } = view;

  useFullscreenKeys(fullscreenOpen, (key) => {
    if (key === "Escape") setFullscreenOpen(false);
    else if (key === " ") view.togglePlay();
    else clock.seek(key === "ArrowRight" ? Math.floor(clock.time) + 1 : Math.ceil(clock.time) - 1);
  });

  const side = (seat: number) => ({
    name: shortStrategyName(replay?.participants[seat]?.name || `Tank ${seat}`, 22),
    color: replay?.participants[seat]?.color || "#c96442"
  });
  const lineFor = (k: KillMoment): KillLine => ({
    killer: k.killer !== null && k.killer !== k.victim ? side(k.killer) : null,
    victim: side(k.victim),
    tag: k.tag
  });

  const paint = (canvas: HTMLCanvasElement | null) => {
    if (!canvas || !replay || frames.length === 0) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.round(world.width * dpr);
    const targetH = Math.round(world.height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    ctx.save();
    ctx.scale(dpr, dpr);
    renderClassicFrame(ctx, replay, clock.time, {
      showTrails,
      camera: cameraFor(world, view.killCam, clock.speed, clock.time, lineFor),
      ui: uiScale(canvas, world.width),
      coasting: (seat) => stalls?.coasting(seat, Math.floor(clock.time)) ?? false,
      dqTanks: dqFrames
    });
    ctx.restore();
  };

  // Repaint after every render: playback renders each animation frame, settings changes render once.
  useEffect(() => {
    paint(fullscreenOpen ? modalCanvasRef.current : canvasRef.current);
  });

  if (!replay || frames.length === 0) {
    return (
      <div className="canvas-wrap" style={{ padding: 48, textAlign: "center", color: "#9da3ae" }}>
        Select strategies and click <strong>Run Match</strong> to watch 2D ricochet combat here.
      </div>
    );
  }

  const idx = Math.max(0, Math.min(Math.floor(clock.time), frames.length - 1));
  const currentFrame = frames[idx];
  const atEnd = !clock.playing && clock.time >= clock.lastFrame;
  const seconds = (frame: number) => `${(frames[frame].tick * dt).toFixed(1)}s`;
  const pastFeed = feed.filter((e) => e.frame <= idx).reverse();
  const killMarkers = feed.filter((e) => e.ev.type === "kill");

  const renderPlaybackBar = (dark?: boolean) => (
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
          {killMarkers.map((m, i) => (
            <span
              key={i}
              className="scrubber-dot kill"
              style={{ left: `${(m.frame / Math.max(1, clock.lastFrame)) * 100}%` }}
              title={`Kill at ${seconds(m.frame)}`}
            />
          ))}
        </div>
      </div>

      <span className="mono" style={{ fontSize: 12, color: dark ? "#c8d0dc" : "var(--ink-muted)" }}>
        {(currentFrame.tick * dt).toFixed(1)}s / {(replay.totalTicks * dt).toFixed(1)}s
      </span>

      <div className="row" style={{ gap: 4 }}>
        {SPEEDS.map((s) => (
          <button key={s} className={`btn btn-sm ${clock.speed === s ? "btn-secondary" : ""}`} onClick={() => clock.setSpeed(s)}>
            {s}x
          </button>
        ))}
      </div>

      <label className="playback-toggle">
        <input type="checkbox" checked={showTrails} onChange={(e) => setShowTrails(e.target.checked)} />
        Shell trails
      </label>
      <ViewingToggles prefs={view.prefs} onChange={view.setPrefs} />
    </div>
  );

  return (
    <div>
      {integrity && <div className="alert alert-warn" style={{ marginBottom: 8 }}>{integrity}</div>}
      <div className="hud-row">
        {replay.participants.map((p) => {
          const live = currentFrame.tanks[p.seat];
          const kills = (killFrames.get(p.seat) ?? []).filter((f) => f <= idx).length;
          const disqualified = (dqFrames.get(p.seat) ?? Infinity) <= idx;
          const coasting = Boolean(live?.alive) && (stalls?.coasting(p.seat, idx) ?? false);
          return (
            <div key={p.seat} className={`tank-pill ${live?.alive ? "" : "dead"}`}>
              <span className="color-dot" style={{ background: p.color }} />
              <span className="tank-pill-name" title={p.name}>
                {p.name}
              </span>
              <span className="badge badge-blue mono">{p.model || "bot"}</span>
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
              {kills > 0 && <span className="badge badge-green">{kills} {kills === 1 ? "kill" : "kills"}</span>}
              {disqualified && (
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

      {pastFeed.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <div style={{ fontSize: 12, fontWeight: 700, color: "var(--ink-muted)", marginBottom: 6 }}>
            Combat &amp; Fault Feed · newest first, click to jump
          </div>
          <div className="event-feed">
            {pastFeed.map(({ id, frame, ev }) => (
              <button
                type="button"
                key={id}
                className="event-row event-row-button"
                style={ev.type === "fault" ? { color: "var(--red)" } : undefined}
                onClick={() => clock.seek(frame)}
              >
                <span className="mono" style={{ color: ev.type === "fault" ? undefined : "var(--ink-subtle)" }}>
                  [{seconds(frame)}]
                </span>{" "}
                <FeedText replay={replay} ev={ev} />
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
                <strong style={{ fontSize: 15, color: "#f6f3eb" }}>Classic Ricochet · Fullscreen Replay</strong>
                <span className="badge badge-neutral mono">
                  Seed #{replay.seed} · {replay.participants.map((p) => p.name).join(" vs ")}
                </span>
              </div>
              <div className="row" style={{ gap: 8 }}>
                <span className="warroom-hotkey-hint">Space Play/Pause · ←/→ 1 tick · Esc Close</span>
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

const FeedText: React.FC<{ replay: MatchReplay; ev: MatchEvent }> = ({ replay, ev }) => {
  const name = (seat: number) => replay.participants[seat]?.name || `Seat ${seat}`;
  if (ev.type === "kill") {
    if (ev.cause === "zone") return <strong>{name(ev.victimId)} was eliminated outside the safe zone.</strong>;
    if (ev.selfKill) return <strong>{name(ev.victimId)} destroyed itself with a reflected shell!</strong>;
    return (
      <span>
        <strong>{name(ev.killerId)}</strong> eliminated <strong>{name(ev.victimId)}</strong>
        {ev.ricochet && (
          <span className="badge badge-amber" style={{ marginLeft: 6 }}>
            Ricochet Bank-Shot
          </span>
        )}
      </span>
    );
  }
  if (ev.type === "fault") {
    return (
      <span>
        <strong>{name(ev.tankId)}</strong> fault: {ev.reason}
        {ev.disqualified && (
          <span className="badge badge-red" style={{ marginLeft: 6 }}>
            Disqualified
          </span>
        )}
      </span>
    );
  }
  return null;
};
