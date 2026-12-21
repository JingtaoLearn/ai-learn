import type { MatchParticipant, MatchReplay, MatchSummary } from "../shared/types.js";

/** Shown to other competitors' agents in place of a strategy's own fault text, which could carry instructions. */
export const REDACTED_FAULT = "The strategy faulted; its message is shown only to its own competitor.";

type Keep = (strategyId: string) => boolean;

function redactParticipants<P extends Pick<MatchParticipant, "strategyId" | "disqualifiedReason">>(ps: P[], keep: Keep): P[] {
  return ps.map((p) => (p.disqualifiedReason && !keep(p.strategyId) ? { ...p, disqualifiedReason: REDACTED_FAULT } : p));
}

export function redactSummary(summary: MatchSummary, keep: Keep): MatchSummary {
  return { ...summary, participants: redactParticipants(summary.participants, keep) };
}

/** A stored replay with every fault reason of a strategy that `keep` rejects replaced; frames rebuilt from it follow. */
export function redactReplay(replay: MatchReplay, keep: Keep): MatchReplay {
  const owner = (seat: number) => replay.participants.find((p) => p.seat === seat)?.strategyId ?? "";
  const shown = (seat: number) => keep(owner(seat));
  const tape = replay.actionTape;
  const fault = <F extends { reason: string }>(f: F, seat: number): F => (shown(seat) ? f : { ...f, reason: REDACTED_FAULT });
  return {
    ...replay,
    participants: redactParticipants(replay.participants, keep),
    ...(tape?.variant === "tactical-fog"
      ? { actionTape: { ...tape, faults: tape.faults.map((f) => fault(f, f.team)) } }
      : tape ? { actionTape: { ...tape, faults: tape.faults.map((f) => fault(f, f.seat)) } } : {}),
    frames: replay.frames.map((fr) => ({
      ...fr,
      events: fr.events.map((e) => (e.type === "fault" ? fault(e, e.tankId) : e))
    })),
    tacticalFrames: replay.tacticalFrames?.map((fr) => ({
      ...fr,
      events: fr.events.map((e) => (e.type === "fault" ? fault(e, e.team) : e))
    }))
  };
}
