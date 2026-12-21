import React from "react";
import { replayAudio } from "./replayAudio";
import type { ViewingPrefs } from "./viewingPrefs";

/** Sound and kill-cam switches for a replay's playback bar; both are on by default and remembered. */
export const ViewingToggles: React.FC<{ prefs: ViewingPrefs; onChange: (patch: Partial<ViewingPrefs>) => void }> = ({
  prefs,
  onChange
}) => (
  <>
    <label className="playback-toggle" title="Sounds for shots, ricochets, hits, explosions and the result">
      <input
        type="checkbox"
        checked={prefs.sound}
        onChange={(e) => {
          if (e.target.checked) replayAudio.unlock();
          onChange({ sound: e.target.checked });
        }}
      />
      Sound
    </label>
    <label className="playback-toggle" title="Slow down and zoom in on every kill; untick to play at normal speed throughout">
      <input type="checkbox" checked={prefs.killCam} onChange={(e) => onChange({ killCam: e.target.checked })} />
      Kill cam
    </label>
  </>
);
