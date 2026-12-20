// A tick gap this long means the process was stopped or starved, so no Runner could reach it either.
const STALL_MS = 30_000;

/**
 * Says when a silent claim may be recovered: never until the server has been up and responsive for
 * twice the grace, so staleness caused by its own restart or stall is not blamed on a Runner.
 */
export function createRecoveryGate(graceMs: number, wallNow = () => Date.now(), monoNow = () => performance.now()) {
  let availableSince = wallNow();
  let tick = monoNow();
  const markAlive = () => {
    const now = monoNow();
    if (now - tick > STALL_MS) availableSince = wallNow();
    tick = now;
  };
  return {
    markAlive,
    open() {
      markAlive();
      return wallNow() - availableSince >= 2 * graceMs;
    }
  };
}
