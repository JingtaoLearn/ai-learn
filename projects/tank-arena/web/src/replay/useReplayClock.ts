import { useCallback, useEffect, useRef, useState } from "react";

export interface ReplayClock {
  /** Frame time; while playing it runs `epilogue` frames past the last frame so end effects finish. */
  time: number;
  playing: boolean;
  speed: number;
  lastFrame: number;
  setSpeed: (speed: number) => void;
  /** Plays from the start again once at or past the last frame. */
  togglePlay: () => void;
  /** Pauses at `time`, clamped to the frames. */
  seek: (time: number) => void;
}

export interface ReplayClockOptions {
  frameCount: number;
  /** Seconds of match time per frame. */
  dt: number;
  epilogue: number;
  /** Playback speed at `time` for the speed the viewer chose. */
  rateAt: (time: number, speed: number) => number;
  /** The span of frame time just played, at the speed it played at. */
  onAdvance: (from: number, to: number, rate: number) => void;
}

/** Real-time replay playback on requestAnimationFrame; restarts when `resetKey` changes. */
export function useReplayClock(resetKey: unknown, options: ReplayClockOptions): ReplayClock {
  const { frameCount, dt, epilogue } = options;
  const lastFrame = Math.max(0, frameCount - 1);
  const end = frameCount > 1 ? lastFrame + epilogue : 0;
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(frameCount > 1);
  const [speed, setSpeed] = useState(1);
  const timeRef = useRef(0);
  const speedRef = useRef(speed);
  speedRef.current = speed;
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    timeRef.current = 0;
    setTime(0);
    setPlaying(frameCount > 1);
  }, [resetKey, frameCount]);

  useEffect(() => {
    if (!playing || frameCount <= 1 || !(dt > 0)) return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const elapsed = Math.min(0.1, (now - last) / 1000);
      last = now;
      const from = timeRef.current;
      const rate = optionsRef.current.rateAt(from, speedRef.current);
      const to = Math.min(end, from + (elapsed / dt) * rate);
      optionsRef.current.onAdvance(from, to, rate);
      timeRef.current = to;
      setTime(to);
      if (to >= end) setPlaying(false);
      else raf = window.requestAnimationFrame(tick);
    };
    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, [playing, frameCount, dt, end]);

  const seek = useCallback(
    (t: number) => {
      setPlaying(false);
      timeRef.current = Math.max(0, Math.min(lastFrame, t));
      setTime(timeRef.current);
    },
    [lastFrame]
  );

  const togglePlay = useCallback(() => {
    if (playing) {
      setPlaying(false);
      return;
    }
    if (timeRef.current >= lastFrame) {
      timeRef.current = 0;
      setTime(0);
    }
    setPlaying(frameCount > 1);
  }, [playing, lastFrame, frameCount]);

  return { time, playing, speed, lastFrame, setSpeed, togglePlay, seek };
}
