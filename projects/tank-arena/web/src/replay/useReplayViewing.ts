import { useCallback, useEffect, useMemo } from "react";
import type { MatchReplay } from "../../../src/shared/types";
import { cameraRect, EPILOGUE_S, KILL_CAM_RATE, killCamAt, killCamRate, type KillCamShot, type KillCamState, type KillMoment } from "./killCam";
import type { KillLine, ReplayCamera } from "./overlay";
import { replayAudio } from "./replayAudio";
import { endCue, type SoundCue } from "./soundCues";
import { useReplayClock, type ReplayClock } from "./useReplayClock";
import { useViewingPrefs, type ViewingPrefs } from "./viewingPrefs";

/** Match time after the last frame at which the result sound plays, so it does not land on the final explosion. */
const END_CUE_DELAY_S = 0.4;

export interface ReplayViewing {
  clock: ReplayClock;
  prefs: ViewingPrefs;
  setPrefs: (patch: Partial<ViewingPrefs>) => void;
  /** The kill cam shot at the current time, when the kill cam is on. */
  killCam: KillCamState | null;
  /** Play or pause from a user gesture, which also lets sound start. */
  togglePlay: () => void;
}

/** Playback with the display-only viewing aids (sound, kill cam); never changes the replay itself. */
export function useReplayViewing(
  replay: MatchReplay | null,
  args: { frameCount: number; dt: number; worldWidth: number; shots: KillCamShot[]; cues: (from: number, to: number) => SoundCue[] }
): ReplayViewing {
  const { frameCount, dt, worldWidth, shots, cues } = args;
  const [prefs, setPrefs] = useViewingPrefs();
  const owner = useMemo(() => Symbol("replay"), []);
  useEffect(() => {
    replayAudio.focus(owner);
    return () => replayAudio.release(owner);
  }, [owner]);

  const endCueAt = Math.max(0, frameCount - 1) + Math.round(END_CUE_DELAY_S / dt);
  const clock = useReplayClock(replay, {
    frameCount,
    dt,
    epilogue: Math.round(EPILOGUE_S / dt),
    rateAt: (t, speed) => (prefs.killCam ? killCamRate(speed, killCamAt(shots, t, dt)?.weight ?? 0) : speed),
    onAdvance: (from, to, rate) => {
      if (!prefs.sound || !replay) return;
      const list = cues(from, to);
      if (from < endCueAt && to >= endCueAt) list.push(endCue(replay));
      replayAudio.play(owner, list, worldWidth, rate);
    }
  });

  const { togglePlay: toggle } = clock;
  const togglePlay = useCallback(() => {
    replayAudio.focus(owner);
    if (prefs.sound) replayAudio.unlock();
    toggle();
  }, [owner, prefs.sound, toggle]);

  return { clock, prefs, setPrefs, killCam: prefs.killCam ? killCamAt(shots, clock.time, dt) : null, togglePlay };
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

/** The renderer's camera for a kill cam state; viewers who prefer reduced motion get the slow-down without the zoom. */
export function cameraFor(
  world: { width: number; height: number },
  state: KillCamState | null,
  speed: number,
  time: number,
  lineFor: (kill: KillMoment) => KillLine
): ReplayCamera | null {
  if (!state) return null;
  return {
    view: prefersReducedMotion() ? { x: 0, y: 0, w: world.width, h: world.height } : cameraRect(world, state),
    weight: state.weight,
    rate: Math.min(speed, KILL_CAM_RATE),
    lines: state.shot.kills.filter((k) => k.frame <= time).map(lineFor)
  };
}
