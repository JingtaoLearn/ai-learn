import React, { useEffect, useRef, useState } from "react";
import type { GameVariant } from "../../../src/shared/types";
import { ENV_ID_PUBLIC, GAME_VARIANT_LIST, isValidEnvId } from "../../../src/shared/variants";
import { api } from "../api";
import { envGamePath, hubPath, navigateTo } from "../router";
import {
  extractConsoleToken,
  extractEnvId,
  getRememberedConsoleToken,
  loadRecentLinks,
  saveRecentLink,
  saveRememberedConsoleToken,
  type SavedEvalLink
} from "../storage";
import { GameVariantIcon, HubMarkIcon, LockIcon, UnlockIcon } from "./Icons";

interface Props {
  initialEnvId: string;
}

export const HomeHub: React.FC<Props> = ({ initialEnvId }) => {
  const initialIsPrivate = initialEnvId !== ENV_ID_PUBLIC && isValidEnvId(initialEnvId);
  const [envMode, setEnvMode] = useState<"public" | "private">(initialIsPrivate ? "private" : "public");
  const [privateInput, setPrivateInput] = useState<string>(initialIsPrivate ? initialEnvId : "");
  const [recentEnvs, setRecentEnvs] = useState<SavedEvalLink[]>(() => loadRecentLinks());

  const [savedToken, setSavedToken] = useState<string>(() => getRememberedConsoleToken());
  const [modalOpen, setModalOpen] = useState<boolean>(false);
  const [tokenInput, setTokenInput] = useState<string>("");
  const [unlocking, setUnlocking] = useState<boolean>(false);
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const tokenInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!modalOpen) return;
    tokenInputRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !unlocking) setModalOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [modalOpen, unlocking]);

  const parsedPrivateEnv = extractEnvId(privateInput);
  const activePrivateEnv =
    parsedPrivateEnv && parsedPrivateEnv !== ENV_ID_PUBLIC ? parsedPrivateEnv : null;
  const effectiveEnvId = envMode === "public" ? ENV_ID_PUBLIC : activePrivateEnv;
  const canEnterGame = Boolean(effectiveEnvId);

  const switchToPublic = () => {
    setEnvMode("public");
    if (window.location.pathname !== "/") {
      navigateTo("/");
    }
  };

  const switchToPrivate = (targetEnvId?: string) => {
    setEnvMode("private");
    if (targetEnvId && targetEnvId !== ENV_ID_PUBLIC) {
      setPrivateInput(targetEnvId);
      setRecentEnvs(
        saveRecentLink({
          envId: targetEnvId,
          name: `ENV ${targetEnvId.slice(0, 8)}`,
          createdAt: new Date().toISOString()
        })
      );
      if (window.location.pathname !== hubPath(targetEnvId)) {
        navigateTo(hubPath(targetEnvId));
      }
    }
  };

  const handlePrivateInputChange = (val: string) => {
    setPrivateInput(val);
    const extracted = extractEnvId(val);
    if (extracted === ENV_ID_PUBLIC) {
      setEnvMode("public");
      if (window.location.pathname !== "/") navigateTo("/");
    } else if (extracted) {
      setPrivateInput(extracted);
      setRecentEnvs(
        saveRecentLink({
          envId: extracted,
          name: `ENV ${extracted.slice(0, 8)}`,
          createdAt: new Date().toISOString()
        })
      );
      if (window.location.pathname !== hubPath(extracted)) {
        navigateTo(hubPath(extracted));
      }
    }
  };

  const handleEnterGame = (variant: GameVariant) => (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (!effectiveEnvId) {
      e.preventDefault();
      return;
    }
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    if (effectiveEnvId !== ENV_ID_PUBLIC) {
      setRecentEnvs(
        saveRecentLink({
          envId: effectiveEnvId,
          name: `ENV ${effectiveEnvId.slice(0, 8)}`,
          gameVariant: variant,
          createdAt: new Date().toISOString()
        })
      );
    }
    navigateTo(envGamePath(effectiveEnvId, variant, "arena"));
  };

  const handleOpenAutoEval = () => {
    if (savedToken) {
      navigateTo(`/console/${savedToken}`);
      return;
    }
    setUnlockError(null);
    setTokenInput("");
    setModalOpen(true);
  };

  const handleUnlockConsole = async (e: React.FormEvent) => {
    e.preventDefault();
    setUnlockError(null);
    const token = extractConsoleToken(tokenInput);
    if (!token) {
      setUnlockError("Enter a 64-character hex token or paste a /console/<token> URL.");
      return;
    }
    setUnlocking(true);
    try {
      await api.getConsoleStatus(token);
      saveRememberedConsoleToken(token);
      setSavedToken(token);
      setTokenInput("");
      setModalOpen(false);
      navigateTo(`/console/${token}`);
    } catch {
      setUnlockError("Invalid console token or the Auto Eval portal is disabled on this server.");
    } finally {
      setUnlocking(false);
    }
  };

  return (
    <div className="app-shell hub-shell">
      <header className="hub-hero">
        <div className="hub-hero-brand">
          <div className="brand-mark hub-mark">
            <HubMarkIcon size={22} />
          </div>
          <div>
            <h1>Tank Arena</h1>
            <p>AI Strategy Competition Platform · Select an environment scope and enter an isolated game arena</p>
          </div>
        </div>
        <div className="hub-hero-actions">
          <a
            href="/talks/ai-tank-battle.html"
            className="btn btn-sm"
            target="_blank"
            rel="noopener"
            title="Slides of the team talk on the Auto Eval experiments (in Chinese)"
          >
            <span>Talk: AI Tank Battle ↗</span>
          </a>
          {savedToken ? (
            <a
              href={`/console/${savedToken}`}
              className="btn btn-sm btn-primary hub-eval-trigger"
              title="Console unlocked on this browser — click to enter directly"
              onClick={(e) => {
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                e.preventDefault();
                navigateTo(`/console/${savedToken}`);
              }}
            >
              <UnlockIcon size={14} />
              <span>Auto Eval →</span>
            </a>
          ) : (
            <button type="button" className="btn btn-sm hub-eval-trigger" onClick={handleOpenAutoEval}>
              <LockIcon size={14} />
              <span>Auto Eval</span>
            </button>
          )}
        </div>
      </header>

      <section className="card hub-env-card" aria-labelledby="hub-env-heading">
        <div className="hub-section-head">
          <div>
            <div className="hub-step">STEP 1 · ENVIRONMENT</div>
            <h2 id="hub-env-heading">Select Environment Scope</h2>
          </div>
          <div className="env-mode-switch" role="radiogroup" aria-label="Environment Type">
            <button
              type="button"
              role="radio"
              aria-checked={envMode === "public"}
              className={`env-mode-btn ${envMode === "public" ? "active" : ""}`}
              onClick={switchToPublic}
            >
              Public Arena
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={envMode === "private"}
              className={`env-mode-btn ${envMode === "private" ? "active" : ""}`}
              onClick={() => switchToPrivate(activePrivateEnv || undefined)}
            >
              Private 64-Hex Env
            </button>
          </div>
        </div>

        {envMode === "public" ? (
          <div className="hub-env-note">
            <span className="badge badge-green">public</span>
            <span>
              Open shared sandbox at <code className="mono">/env/public/games/&lt;game&gt;</code> — strategies,
              replays, tournaments, and leaderboards are visible to everyone.
            </span>
          </div>
        ) : (
          <div className="hub-private-box">
            <div className="hub-private-input-row">
              <input
                type="text"
                className="mono"
                aria-label="Private 64-hex environment ID or URL"
                placeholder="Paste 64-hex environment ID or full /env/<64-hex>/... URL"
                value={privateInput}
                onChange={(e) => handlePrivateInputChange(e.target.value)}
                spellCheck={false}
              />
              {privateInput && (
                <button
                  type="button"
                  className="btn hub-row-btn"
                  onClick={() => {
                    setPrivateInput("");
                    if (window.location.pathname !== "/") navigateTo("/");
                  }}
                >
                  Clear
                </button>
              )}
              {activePrivateEnv && (
                <a
                  href={`/env/${activePrivateEnv}/eval`}
                  className="btn hub-row-btn"
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                    e.preventDefault();
                    navigateTo(`/env/${activePrivateEnv}/eval`);
                  }}
                >
                  Experiment Progress →
                </a>
              )}
            </div>

            <div className="hub-private-status">
              {activePrivateEnv ? (
                <span className="badge badge-green mono">
                  ✓ Isolated env ready: {activePrivateEnv.slice(0, 12)}…{activePrivateEnv.slice(-6)}
                </span>
              ) : privateInput.trim() ? (
                <span className="badge badge-red">
                  Expected a 64-character hex environment ID (or a Tank Arena /env/… link).
                </span>
              ) : (
                <span className="muted">
                  Private environments are unenumerable blind sandboxes created by Auto Eval or custom API calls.
                </span>
              )}
            </div>

            {recentEnvs.length > 0 && (
              <div className="hub-recent-envs">
                <span className="hub-recent-label">Recent environments:</span>
                {recentEnvs.slice(0, 6).map((item) => (
                  <button
                    key={item.envId}
                    type="button"
                    className={`hub-recent-chip ${activePrivateEnv === item.envId ? "active" : ""}`}
                    onClick={() => switchToPrivate(item.envId)}
                    title={item.envId}
                  >
                    <span className="mono">{item.envId.slice(0, 8)}</span>
                    {item.name && item.name !== `ENV ${item.envId.slice(0, 8)}` && (
                      <span className="hub-recent-name">{item.name}</span>
                    )}
                    {item.gameVariant && <span className="hub-recent-var">{item.gameVariant}</span>}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      <section className="hub-games-section" aria-labelledby="hub-games-heading">
        <div className="hub-section-head" style={{ marginBottom: 12 }}>
          <div>
            <div className="hub-step">STEP 2 · GAME</div>
            <h2 id="hub-games-heading">Choose a Game</h2>
          </div>
          <span className="muted">Each game runs in its own isolated scope and URL namespace</span>
        </div>

        <div className="hub-games-grid">
          {GAME_VARIANT_LIST.map((gv) => {
            const targetUrl = effectiveEnvId ? envGamePath(effectiveEnvId, gv.id, "arena") : "#";
            const displayPath = effectiveEnvId
              ? `/env/${effectiveEnvId === ENV_ID_PUBLIC ? "public" : `${effectiveEnvId.slice(0, 8)}…`}/games/${gv.id}/arena`
              : `/env/<64-hex>/games/${gv.id}/arena`;
            return (
              <article
                key={gv.id}
                className={`card hub-game-card ${gv.id === "tactical-fog" ? "hub-game-card-fog" : "hub-game-card-classic"}`}
              >
                <div className="hub-game-top">
                  <div className={`hub-game-mark ${gv.id === "tactical-fog" ? "hub-game-mark-fog" : ""}`}>
                    <GameVariantIcon variant={gv.id} size={22} />
                  </div>
                  <div className="hub-game-title-wrap">
                    <h3>{gv.label}</h3>
                    <div className="hub-game-slug mono">{gv.id}</div>
                  </div>
                </div>

                <p className="hub-game-summary">{gv.summary}</p>

                <div className="hub-game-tags">
                  {gv.highlights.map((tag) => (
                    <span key={tag} className="badge badge-neutral">
                      {tag}
                    </span>
                  ))}
                </div>

                <div className="hub-game-footer">
                  <span className="hub-game-path mono" title={targetUrl}>
                    {displayPath}
                  </span>
                  {canEnterGame ? (
                    <a href={targetUrl} className="btn btn-primary" onClick={handleEnterGame(gv.id)}>
                      Enter {gv.shortLabel} →
                    </a>
                  ) : (
                    <button type="button" className="btn btn-primary" disabled>
                      Enter {gv.shortLabel} →
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      </section>

      {modalOpen && (
        <div
          className="hub-modal-backdrop"
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget && !unlocking) setModalOpen(false);
          }}
        >
          <div
            className="hub-modal-card"
            role="dialog"
            aria-modal="true"
            aria-labelledby="hub-unlock-title"
          >
            <div className="hub-modal-head">
              <div>
                <div className="hub-step">AUTO EVAL</div>
                <h2 id="hub-unlock-title">Unlock Auto Eval Console</h2>
              </div>
              <button
                type="button"
                className="hub-modal-close"
                aria-label="Close"
                disabled={unlocking}
                onClick={() => setModalOpen(false)}
              >
                ×
              </button>
            </div>

            <p className="muted" style={{ margin: "6px 0 14px" }}>
              Paste your 64-character hex console token (or <code>/console/…</code> link). Once verified, this browser
              will open Auto Eval directly without prompting again.
            </p>

            <form className="hub-modal-form" onSubmit={handleUnlockConsole}>
              <input
                ref={tokenInputRef}
                type="password"
                className="mono"
                aria-label="64-hex Auto Eval Console Token"
                placeholder="64-hex console token or /console/<token> URL"
                value={tokenInput}
                onChange={(e) => {
                  setTokenInput(e.target.value);
                  if (unlockError) setUnlockError(null);
                }}
                autoComplete="off"
                spellCheck={false}
              />

              {unlockError && (
                <div className="alert alert-err" role="alert" style={{ margin: 0 }}>
                  {unlockError}
                </div>
              )}

              <div className="hub-modal-actions">
                <button
                  type="button"
                  className="btn"
                  disabled={unlocking}
                  onClick={() => setModalOpen(false)}
                >
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary" disabled={unlocking || !tokenInput.trim()}>
                  {unlocking ? "Verifying…" : "Unlock & Enter →"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
