import type { GameVariant } from "../../src/shared/types";
import { ENV_ID_PUBLIC, isValidEnvId } from "../../src/shared/variants";

export const CONSOLE_TOKEN_STORAGE_KEY = "tank_arena_console_token";
export const RECENT_ENVS_KEY = "tank_arena_recent_eval_envs";

const HEX_64_REGEX = /^[0-9a-f]{64}$/i;

export interface SavedEvalLink {
  envId: string;
  name: string;
  gameVariant?: GameVariant;
  createdAt: string;
}

export function loadRecentLinks(): SavedEvalLink[] {
  try {
    const raw = localStorage.getItem(RECENT_ENVS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is SavedEvalLink =>
        Boolean(item && typeof item.envId === "string" && isValidEnvId(item.envId))
    );
  } catch {
    return [];
  }
}

export function saveRecentLink(item: SavedEvalLink): SavedEvalLink[] {
  if (!isValidEnvId(item.envId) || item.envId === ENV_ID_PUBLIC) return loadRecentLinks();
  const existing = loadRecentLinks();
  const prevMatch = existing.find((x) => x.envId === item.envId);
  const merged: SavedEvalLink = {
    envId: item.envId,
    name: item.name || prevMatch?.name || `ENV ${item.envId.slice(0, 8)}`,
    gameVariant: item.gameVariant || prevMatch?.gameVariant,
    createdAt: item.createdAt || prevMatch?.createdAt || new Date().toISOString()
  };
  const next = [merged, ...existing.filter((x) => x.envId !== item.envId)].slice(0, 16);
  try {
    localStorage.setItem(RECENT_ENVS_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
  return next;
}

export function getRememberedConsoleToken(): string {
  try {
    const val = (localStorage.getItem(CONSOLE_TOKEN_STORAGE_KEY) || "").trim().toLowerCase();
    return HEX_64_REGEX.test(val) ? val : "";
  } catch {
    return "";
  }
}

export function saveRememberedConsoleToken(token: string): void {
  const clean = token.trim().toLowerCase();
  if (!HEX_64_REGEX.test(clean)) return;
  try {
    localStorage.setItem(CONSOLE_TOKEN_STORAGE_KEY, clean);
  } catch {
    // ignore storage errors
  }
}

export function clearRememberedConsoleToken(): void {
  try {
    localStorage.removeItem(CONSOLE_TOKEN_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

/**
 * Extracts either `"public"` or a 64-hex private environment ID from raw input
 * or a pasted Tank Arena URL (e.g. `https://tank.ai.jingtao.fun/env/<64-hex>/...`).
 */
export function extractEnvId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase() === ENV_ID_PUBLIC) return ENV_ID_PUBLIC;
  if (HEX_64_REGEX.test(trimmed)) return trimmed.toLowerCase();
  const urlMatch = trimmed.match(/\/env\/(public|[0-9a-f]{64})(?:\/|\?|#|$)/i);
  if (urlMatch) return urlMatch[1].toLowerCase();
  return null;
}

/**
 * Extracts a 64-hex Auto Eval console token from raw input or a pasted `/console/<64-hex>` URL.
 */
export function extractConsoleToken(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (HEX_64_REGEX.test(trimmed)) return trimmed.toLowerCase();
  const urlMatch = trimmed.match(/\/console\/([0-9a-f]{64})(?:\/|\?|#|$)/i);
  if (urlMatch) return urlMatch[1].toLowerCase();
  return null;
}
