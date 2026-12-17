import type { GameVariant } from "./types.js";

export interface GameVariantMeta {
  id: GameVariant;
  slug: GameVariant;
  shortMark: string;
  label: string;
  shortLabel: string;
  tagline: string;
  summary: string;
  highlights: string[];
  llmsPath: string;
  llmsIteratePath: string;
  supportsFfa: boolean;
  defaultMode: "1v1" | "2v2-fog";
  limits: {
    maxCodeBytes: number;
    avgTickMs: number;
    peakTickMs: number;
    maxStrikes: number;
  };
  defaultSparringOpponents: string[];
}

export const GAME_VARIANTS: Record<GameVariant, GameVariantMeta> = {
  classic: {
    id: "classic",
    slug: "classic",
    shortMark: "CR",
    label: "Classic Ricochet",
    shortLabel: "Classic",
    tagline: "2D Ricochet Maze · 1v1 / FFA · Full Visibility · 1-Hit Kill",
    summary:
      "Fast-paced 2D maze combat with up to 3-bounce ricochet physics, full map visibility, realistic thinking latency, and a 75s shrinking safe zone.",
    highlights: ["1v1 / FFA", "3-Bounce Ricochet", "Full Visibility", "75s Safe Zone"],
    llmsPath: "/llms.txt",
    llmsIteratePath: "/llms-iterate.txt",
    supportsFfa: true,
    defaultMode: "1v1",
    limits: {
      maxCodeBytes: 65536,
      avgTickMs: 8,
      peakTickMs: 25,
      maxStrikes: 3
    },
    defaultSparringOpponents: [
      "builtin-chaser-bot",
      "builtin-phantom-dodger",
      "builtin-ricochet-sniper"
    ]
  },
  "tactical-fog": {
    id: "tactical-fog",
    slug: "tactical-fog",
    shortMark: "TF",
    label: "Tactical Fog 2v2",
    shortLabel: "Tactical Fog",
    tagline: "2v2 Squad Fog of War · Unknown Map · Armor · Bushes · Ammo Depots · Smoke & Ram",
    summary:
      "Realistic 2v2 squad tactics under 3-state fog of war with shared team vision, directional armor, concealed bushes, 24-round ammo resupply, and independent turrets.",
    highlights: ["2v2 Squad", "3-State Fog of War", "Directional Armor", "Ammo & Resupply"],
    llmsPath: "/llms-tactical.txt",
    llmsIteratePath: "/llms-tactical-iterate.txt",
    supportsFfa: false,
    defaultMode: "2v2-fog",
    limits: {
      maxCodeBytes: 65536,
      avgTickMs: 12,
      peakTickMs: 30,
      maxStrikes: 3
    },
    defaultSparringOpponents: [
      "builtin-tac-frontier-recruits",
      "builtin-tac-iron-vanguard",
      "builtin-tac-shadow-pincer"
    ]
  }
};

export const GAME_VARIANT_LIST: GameVariantMeta[] = [
  GAME_VARIANTS.classic,
  GAME_VARIANTS["tactical-fog"]
];

export function isGameVariant(raw: string | null | undefined): raw is GameVariant {
  return raw === "classic" || raw === "tactical-fog";
}

export function parseGameVariant(raw: string | null | undefined): GameVariant {
  return raw === "tactical-fog" ? "tactical-fog" : "classic";
}

export function getGameVariantMeta(variant: GameVariant): GameVariantMeta {
  return GAME_VARIANTS[variant];
}

export const ENV_ID_PUBLIC = "public";
const PRIVATE_ENV_REGEX = /^[0-9a-f]{64}$/;

export function isValidEnvId(raw: string | null | undefined): raw is string {
  if (!raw) return false;
  return raw === ENV_ID_PUBLIC || PRIVATE_ENV_REGEX.test(raw);
}

export function normalizeEnvId(raw: string | null | undefined): string {
  const s = (raw || "").trim().toLowerCase();
  if (s === ENV_ID_PUBLIC) return ENV_ID_PUBLIC;
  if (PRIVATE_ENV_REGEX.test(s)) return s;
  return ENV_ID_PUBLIC;
}
