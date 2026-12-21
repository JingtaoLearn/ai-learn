import { useSyncExternalStore } from "react";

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

// One store for the page, so every open replay (inline and modal) follows the same switches.
let current: ViewingPrefs | null = null;
const listeners = new Set<() => void>();
const snapshot = () => (current ??= loadViewingPrefs());
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

function update(patch: Partial<ViewingPrefs>): void {
  current = { ...snapshot(), ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    // storage may be unavailable; the choice still holds on this page
  }
  listeners.forEach((l) => l());
}

export function useViewingPrefs(): [ViewingPrefs, (patch: Partial<ViewingPrefs>) => void] {
  return [useSyncExternalStore(subscribe, snapshot, () => DEFAULTS), update];
}
