import type { CueKind, SoundCue } from "./soundCues";

interface Kit {
  ctx: AudioContext;
  noise: AudioBuffer;
}

/** Most important first: when cues crowd one animation frame, the tail is dropped. */
const PRIORITY: CueKind[] = [
  "kill", "dq", "win", "draw", "zone", "hit", "ram", "fire", "heardRam", "heardFire", "fault", "bounce", "reload", "burn"
];
/** Seconds before the same kind of sound may play again. */
const MIN_GAP: Record<CueKind, number> = {
  kill: 0.12, dq: 0.3, win: 1, draw: 1, zone: 1, hit: 0.06, ram: 0.1, fire: 0.045, heardRam: 0.1, heardFire: 0.08,
  fault: 0.3, bounce: 0.05, reload: 0.1, burn: 0.3
};
const MAX_PER_FRAME = 6;

function envelope(g: GainNode, at: number, peak: number, attack: number, decay: number): void {
  g.gain.setValueAtTime(0.0001, at);
  g.gain.exponentialRampToValueAtTime(peak, at + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, at + attack + decay);
}

function tone(
  k: Kit, out: AudioNode, at: number, type: OscillatorType, f0: number, f1: number, peak: number, dur: number, attack = 0.004
): void {
  const o = k.ctx.createOscillator();
  o.type = type;
  o.frequency.setValueAtTime(f0, at);
  if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(f1, at + dur);
  const g = k.ctx.createGain();
  envelope(g, at, peak, attack, dur);
  o.connect(g).connect(out);
  o.start(at);
  o.stop(at + attack + dur + 0.05);
}

function hiss(
  k: Kit, out: AudioNode, at: number, filter: BiquadFilterType, f0: number, f1: number, peak: number, dur: number, attack = 0.003
): void {
  const src = k.ctx.createBufferSource();
  src.buffer = k.noise;
  const bq = k.ctx.createBiquadFilter();
  bq.type = filter;
  bq.Q.value = 0.8;
  bq.frequency.setValueAtTime(f0, at);
  if (f1 !== f0) bq.frequency.exponentialRampToValueAtTime(f1, at + dur);
  const g = k.ctx.createGain();
  envelope(g, at, peak, attack, dur);
  src.connect(bq).connect(g).connect(out);
  src.start(at, Math.random() * 0.5);
  src.stop(at + attack + dur + 0.05);
}

/** `p` scales pitch and 1/p stretches length, so slow motion sounds slowed down. */
const VOICES: Record<CueKind, (k: Kit, out: AudioNode, at: number, p: number) => void> = {
  fire: (k, o, t, p) => {
    tone(k, o, t, "sine", 150 * p, 48 * p, 0.5, 0.16 / p);
    hiss(k, o, t, "bandpass", 1100 * p, 700 * p, 0.28, 0.07 / p);
  },
  bounce: (k, o, t, p) => {
    tone(k, o, t, "triangle", 2300 * p, 1600 * p, 0.12, 0.1 / p);
    hiss(k, o, t, "highpass", 5000, 5000, 0.05, 0.025 / p);
  },
  hit: (k, o, t, p) => {
    tone(k, o, t, "triangle", 300 * p, 150 * p, 0.3, 0.12 / p);
    hiss(k, o, t, "bandpass", 1500 * p, 900 * p, 0.25, 0.1 / p);
  },
  ram: (k, o, t, p) => {
    hiss(k, o, t, "lowpass", 700 * p, 250 * p, 0.45, 0.3 / p);
    tone(k, o, t, "sawtooth", 90 * p, 55 * p, 0.12, 0.25 / p);
  },
  kill: (k, o, t, p) => {
    hiss(k, o, t, "lowpass", 2600 * p, 140 * p, 0.85, 1.0 / p, 0.006);
    tone(k, o, t, "sine", 85 * p, 30 * p, 0.7, 0.65 / p);
  },
  reload: (k, o, t) => {
    tone(k, o, t, "square", 950, 950, 0.05, 0.03);
    tone(k, o, t + 0.07, "square", 1400, 1400, 0.05, 0.035);
  },
  burn: (k, o, t, p) => {
    hiss(k, o, t, "highpass", 2600, 2600, 0.06, 0.14 / p);
    tone(k, o, t, "sine", 180 * p, 140 * p, 0.04, 0.12 / p);
  },
  fault: (k, o, t) => tone(k, o, t, "square", 140, 120, 0.06, 0.18),
  dq: (k, o, t) => tone(k, o, t, "sawtooth", 440, 70, 0.12, 0.6),
  zone: (k, o, t) => {
    for (let i = 0; i < 2; i++) tone(k, o, t + i * 0.45, "triangle", 520, 820, 0.09, 0.4, 0.05);
  },
  win: (k, o, t) => {
    [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => tone(k, o, t + i * 0.11, "triangle", f, f, 0.12, i === 3 ? 0.6 : 0.25));
  },
  draw: (k, o, t) => {
    tone(k, o, t, "triangle", 392, 392, 0.1, 0.35);
    tone(k, o, t + 0.28, "triangle", 311.13, 311.13, 0.1, 0.5);
  },
  heardFire: (k, o, t, p) => {
    hiss(k, o, t, "lowpass", 380, 380, 0.22, 0.22 / p);
    tone(k, o, t, "sine", 90 * p, 45 * p, 0.2, 0.22 / p);
  },
  heardRam: (k, o, t, p) => hiss(k, o, t, "lowpass", 260, 260, 0.25, 0.3 / p)
};

/** Replay sound effects synthesized with Web Audio; one shared context for every replay on the page. */
class ReplayAudio {
  private kit: Kit | null = null;
  private master: GainNode | null = null;
  private lastAt = new Map<CueKind, number>();
  /** Players by recency; only the last one is heard, e.g. a replay modal over a playing inline replay. */
  private owners: symbol[] = [];

  focus(owner: symbol): void {
    this.owners = [...this.owners.filter((o) => o !== owner), owner];
  }

  release(owner: symbol): void {
    this.owners = this.owners.filter((o) => o !== owner);
  }

  /** Creates or resumes the context; call from a user gesture so browsers let it start. */
  unlock(): void {
    const kit = this.ensure();
    if (kit && kit.ctx.state === "suspended") void kit.ctx.resume().catch(() => undefined);
  }

  /** Plays `owner`'s cues at its replay's current speed; `worldWidth` maps x to stereo position. */
  play(owner: symbol, cues: SoundCue[], worldWidth: number, rate: number): void {
    if (cues.length === 0 || this.owners[this.owners.length - 1] !== owner) return;
    const kit = this.ensure();
    if (!kit || !this.master) return;
    if (kit.ctx.state !== "running") {
      void kit.ctx.resume().catch(() => undefined);
      return;
    }
    const now = kit.ctx.currentTime;
    const p = rate >= 1 ? 1 : 0.6 + 0.4 * Math.max(0, (rate - 0.25) / 0.75);
    const ordered = [...cues].sort((a, b) => PRIORITY.indexOf(a.kind) - PRIORITY.indexOf(b.kind));
    let played = 0;
    for (const cue of ordered) {
      if (played >= MAX_PER_FRAME) break;
      if (now - (this.lastAt.get(cue.kind) ?? -Infinity) < MIN_GAP[cue.kind]) continue;
      this.lastAt.set(cue.kind, now);
      played++;
      let out: AudioNode = this.master;
      if (cue.x !== null && typeof kit.ctx.createStereoPanner === "function") {
        const pan = kit.ctx.createStereoPanner();
        pan.pan.value = Math.max(-1, Math.min(1, (cue.x / worldWidth) * 2 - 1)) * 0.75;
        pan.connect(this.master);
        out = pan;
      }
      VOICES[cue.kind](kit, out, now + 0.005, p);
    }
  }

  private ensure(): Kit | null {
    if (this.kit) return this.kit;
    if (typeof window === "undefined") return null;
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    const ctx = new Ctor();
    const noise = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
    const data = noise.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    const comp = ctx.createDynamicsCompressor();
    this.master = ctx.createGain();
    this.master.gain.value = 0.5;
    this.master.connect(comp).connect(ctx.destination);
    this.kit = { ctx, noise };
    // A page opened from a link has no gesture yet; the first one starts sound.
    const resume = () => {
      void ctx.resume()
        .then(() => ["pointerdown", "keydown"].forEach((e) => window.removeEventListener(e, resume)))
        .catch(() => undefined);
    };
    ["pointerdown", "keydown"].forEach((e) => window.addEventListener(e, resume));
    return this.kit;
  }
}

export const replayAudio = new ReplayAudio();
