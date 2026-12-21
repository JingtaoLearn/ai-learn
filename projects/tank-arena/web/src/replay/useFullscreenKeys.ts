import { useEffect, useRef } from "react";

export type FullscreenKey = "Escape" | " " | "ArrowLeft" | "ArrowRight";

/** Shortcuts for a fullscreen replay, taken in the capture phase so the replay modal underneath never sees them. */
export function useFullscreenKeys(open: boolean, onKey: (key: FullscreenKey) => void): void {
  const handler = useRef(onKey);
  handler.current = onKey;
  useEffect(() => {
    if (!open) return;
    const listen = (e: KeyboardEvent) => {
      if (e.key !== "Escape" && e.key !== " " && e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      e.stopPropagation();
      handler.current(e.key);
    };
    window.addEventListener("keydown", listen, true);
    return () => window.removeEventListener("keydown", listen, true);
  }, [open]);
}
