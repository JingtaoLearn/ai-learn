import { useCallback, useState } from "react";

/** Viewing aids for replays; display only, they never touch a match or an experiment. */
export interface ViewingPrefs {
  sound: boolean;
  killCam: boolean;
}

const KEY = "tank_arena_replay_viewing";
const DEFAULTS: ViewingPrefs = { sound: true, killCam: true };

export function loadViewingPrefs(): ViewingPrefs {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || "{}") as Partial<ViewingPrefs>;
    return {
      sound: typeof saved.sound === "boolean" ? saved.sound : DEFAULTS.sound,
      killCam: typeof saved.killCam === "boolean" ? saved.killCam : DEFAULTS.killCam
    };
  } catch {
    return { ...DEFAULTS };
  }
}

export function useViewingPrefs(): [ViewingPrefs, (patch: Partial<ViewingPrefs>) => void] {
  const [prefs, setPrefs] = useState(loadViewingPrefs);
  const update = useCallback((patch: Partial<ViewingPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      try {
        localStorage.setItem(KEY, JSON.stringify(next));
      } catch {
        // storage may be unavailable; the choice still holds for this replay
      }
      return next;
    });
  }, []);
  return [prefs, update];
}
