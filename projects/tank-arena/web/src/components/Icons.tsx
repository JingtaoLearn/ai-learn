import React from "react";
import type { GameVariant } from "../../../src/shared/types";

interface IconProps {
  size?: number;
}

/** Platform Hub emblem: minimal geometric arena corners + center reticle */
export const HubMarkIcon: React.FC<IconProps> = ({ size = 20 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 9V5h4M20 9V5h-4M4 15v4h4M20 15v4h-4" />
    <circle cx="12" cy="12" r="3" />
    <path d="M12 7v2M12 15v2M7 12h2M15 12h2" />
  </svg>
);

/** Classic Ricochet emblem: angled wall bounce trajectory + projectile point */
export const ClassicRicochetIcon: React.FC<IconProps> = ({ size = 20 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 6h16" strokeWidth="2.4" />
    <path d="M5 18L12 9l7 7" />
    <path d="M15 16h4v-4" />
    <circle cx="12" cy="9" r="1.5" fill="currentColor" stroke="none" />
  </svg>
);

/** Tactical Fog 2v2 emblem: radar sweep sector + 2-tank squad pips */
export const TacticalFogIcon: React.FC<IconProps> = ({ size = 20 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="8.5" strokeOpacity="0.45" />
    <path d="M12 12L18 6" />
    <path d="M12 3.5A8.5 8.5 0 0 1 20.5 12" strokeWidth="2.4" />
    <circle cx="9.5" cy="14.5" r="1.8" fill="currentColor" stroke="none" />
    <circle cx="14.5" cy="15.5" r="1.8" fill="currentColor" stroke="none" />
  </svg>
);

/** Auto Eval Console emblem: multi-round benchmark bars */
export const AutoEvalIcon: React.FC<IconProps> = ({ size = 20 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 19h16" />
    <rect x="6" y="11" width="3" height="8" rx="1" />
    <rect x="11" y="7" width="3" height="12" rx="1" />
    <rect x="16" y="4" width="3" height="15" rx="1" />
  </svg>
);

export const LockIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="5" y="11" width="14" height="10" rx="2" />
    <path d="M8 11V7a4 4 0 0 1 8 0v4" />
  </svg>
);

export const UnlockIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="5" y="11" width="14" height="10" rx="2" />
    <path d="M8 11V7a4 4 0 0 1 7.4-2" />
  </svg>
);

export function GameVariantIcon({ variant, size = 20 }: { variant: GameVariant; size?: number }) {
  return variant === "tactical-fog" ? <TacticalFogIcon size={size} /> : <ClassicRicochetIcon size={size} />;
}
