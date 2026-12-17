import React, { useEffect, useState } from "react";
import type {
  GameVariant,
  PromptKind,
  PromptRecord,
  StrategyRecord,
  TournamentSummary
} from "../../../src/shared/types";
import { api } from "../api";
import { buildClientIteratePrompt, getRelevantTournaments } from "../iteratePrompt";
import { parseRoute } from "../router";

interface Props {
  variant: GameVariant;
  prompts: PromptRecord[];
  strategies: StrategyRecord[];
  tournaments: TournamentSummary[];
  activeInitialVersion: string;
  activeIterateVersion: string;
  llmsTxtUrl: string;
  llmsIterateTxtUrl: string;
  bootstrapPrompt: string;
  onPromptsChanged: () => void;
}

export const PromptsTab: React.FC<Props> = ({
  variant,
  prompts,
  strategies,
  tournaments,
  activeInitialVersion,
  activeIterateVersion,
  llmsTxtUrl,
  llmsIterateTxtUrl,
  bootstrapPrompt,
  onPromptsChanged
}) => {
  const [editorKind, setEditorKind] = useState<PromptKind>("initial");
  const [title, setTitle] = useState("");
  const [changelog, setChangelog] = useState("");
  const [content, setContent] = useState("");
  const [activate, setActivate] = useState(true);
  const [busy, setBusy] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<{ kind: "ok" | "err" | "info"; text: string } | null>(null);

  // Interactive Round 2+ Iteration Prompt Builder
  const customStrategies = strategies.filter((s) => !s.isBuiltin);
  const [iterStrategyId, setIterStrategyId] = useState("");
  const [iterTournamentId, setIterTournamentId] = useState("");

  useEffect(() => {
    setIterStrategyId("");
    setIterTournamentId("");
  }, [variant]);

  useEffect(() => {
    if (!iterStrategyId && customStrategies.length > 0) {
      setIterStrategyId(customStrategies[0].id);
    }
  }, [customStrategies, iterStrategyId]);

  useEffect(() => {
    const matching = prompts.filter((p) => p.kind === editorKind);
    if (matching.length > 0) {
      const current = matching.find((p) => p.isActive) || matching[0];
      setTitle(current.title);
      setContent(current.content);
    }
  }, [editorKind, prompts]);

  const selectedIterStrategy =
    customStrategies.find((s) => s.id === iterStrategyId) || strategies.find((s) => s.id === iterStrategyId);

  const relevantTours = selectedIterStrategy
    ? getRelevantTournaments(tournaments, selectedIterStrategy.id)
    : [];

  // Keep selected tournament valid whenever strategy changes
  useEffect(() => {
    if (!selectedIterStrategy) return;
    if (iterTournamentId && relevantTours.some((rt) => rt.tournament.id === iterTournamentId)) return;
    setIterTournamentId(relevantTours[0]?.tournament.id || "");
  }, [selectedIterStrategy?.id, tournaments]);

  const selectedTourEntry = relevantTours.find((rt) => rt.tournament.id === iterTournamentId);

  const generatedIteratePrompt = selectedIterStrategy
    ? buildClientIteratePrompt(
        {
          id: selectedIterStrategy.id,
          gameVariant: selectedIterStrategy.gameVariant,
          name: selectedIterStrategy.name,
          version: selectedIterStrategy.version,
          iterationRound: selectedIterStrategy.iterationRound,
          model: selectedIterStrategy.model,
          author: selectedIterStrategy.author
        },
        selectedTourEntry
          ? {
              id: selectedTourEntry.tournament.id,
              name: selectedTourEntry.tournament.name,
              matchCount: selectedTourEntry.games
            }
          : null
      )
    : "Submit at least one Round 1 strategy first to generate a targeted Round 2+ iteration prompt.";

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 2000);
    } catch {
      setStatusMsg({ kind: "info", text: "Clipboard unavailable; select and copy the text manually." });
    }
  };

  const handlePublish = async () => {
    if (!title.trim() || !content.trim()) {
      setStatusMsg({ kind: "err", text: "Title and prompt content are required." });
      return;
    }
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await api.createPrompt({
        gameVariant: variant,
        kind: editorKind,
        title: title.trim(),
        changelog: changelog.trim() || "Updated agent instructions",
        content,
        activate
      });
      setChangelog("");
      setStatusMsg({
        kind: "ok",
        text: `Published immutable ${res.prompt.kind} prompt version ${res.prompt.version}${res.prompt.isActive ? " (now active)" : ""}.`
      });
      onPromptsChanged();
    } catch (err) {
      setStatusMsg({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleActivate = async (version: string, kind: PromptKind) => {
    setBusy(true);
    setStatusMsg(null);
    try {
      await api.activatePrompt(version);
      setStatusMsg({
        kind: "ok",
        text: `Prompt ${version} is now active for ${kind === "iterate" ? "/llms-iterate.txt" : "/llms.txt"}.`
      });
      onPromptsChanged();
    } catch (err) {
      setStatusMsg({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const filteredPrompts = prompts.filter((p) => p.kind === editorKind);

  return (
    <div>
      <div className="grid-2" style={{ marginBottom: 16 }}>
        <div className="card" style={{ marginBottom: 0 }}>
          <div className="card-title">
            <span>Round 1 · Initial Build Quickstart</span>
            <span className="badge badge-green mono">{activeInitialVersion || "—"}</span>
          </div>
          <p style={{ marginTop: 0, color: "var(--ink-muted)", fontSize: 13 }}>
            Cold-start benchmark: test how well an AI builds a strategy from scratch using only the spec and built-in
            sparring bots.
          </p>
          <pre className="spec-pre" style={{ whiteSpace: "pre-wrap" }}>
            {bootstrapPrompt}
          </pre>
          <div className="row" style={{ marginTop: 10 }}>
            <button className="btn btn-primary btn-sm" onClick={() => copyText("boot-init", bootstrapPrompt)}>
              {copiedKey === "boot-init" ? "Copied!" : "Copy Initial Prompt"}
            </button>
            <a className="btn btn-sm" href={llmsTxtUrl} target="_blank" rel="noreferrer">
              /llms.txt
            </a>
          </div>
        </div>

        <div className="card" style={{ marginBottom: 0 }}>
          <div className="card-title">
            <span>Round 2+ · Iterative Optimization Launcher</span>
            <span className="badge badge-blue mono">{activeIterateVersion || "—"}</span>
          </div>
          <p style={{ marginTop: 0, color: "var(--ink-muted)", fontSize: 13 }}>
            Continuous improvement benchmark: pick a strategy &amp; tournament so the AI diagnoses its own losses, spars
            against real platform rivals, and submits a linked child version (<code>R1 → R2 → R3</code>).
          </p>
          <div className="grid-2" style={{ gap: 8, marginBottom: 8 }}>
            <div className="field" style={{ marginBottom: 0 }}>
              <label>Base Strategy (Exact Version)</label>
              <select value={iterStrategyId} onChange={(e) => setIterStrategyId(e.target.value)}>
                {customStrategies.length === 0 && <option value="">No custom strategies yet</option>}
                {customStrategies.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} R{s.iterationRound} · {s.version} [{s.model}] · {s.author}
                  </option>
                ))}
              </select>
            </div>
            <div className="field" style={{ marginBottom: 0 }}>
              <label>Allowed Match Scope ({relevantTours.length} tournaments)</label>
              <select value={iterTournamentId} onChange={(e) => setIterTournamentId(e.target.value)}>
                <option value="">All recorded matches of this strategy</option>
                {relevantTours.map((rt) => (
                  <option key={rt.tournament.id} value={rt.tournament.id}>
                    {rt.tournament.name} (#{rt.rank} · {rt.wdl} · {rt.games}g)
                  </option>
                ))}
              </select>
            </div>
          </div>
          <pre className="spec-pre" style={{ whiteSpace: "pre-wrap" }}>
            {generatedIteratePrompt}
          </pre>
          <div className="row" style={{ marginTop: 10 }}>
            <button
              className="btn btn-primary btn-sm"
              disabled={!selectedIterStrategy}
              onClick={() => copyText("boot-iter", generatedIteratePrompt)}
            >
              {copiedKey === "boot-iter" ? "Copied!" : "Copy Iterate Prompt"}
            </button>
            <a className="btn btn-sm" href={llmsIterateTxtUrl} target="_blank" rel="noreferrer">
              /llms-iterate.txt
            </a>
            {selectedIterStrategy && (
              <a
                className="btn btn-sm"
                href={`/api/env/${encodeURIComponent(parseRoute(window.location.pathname, window.location.search).envId)}/strategies/${encodeURIComponent(selectedIterStrategy.id)}/analysis${iterTournamentId ? `?tournamentId=${encodeURIComponent(iterTournamentId)}` : ""}`}
                target="_blank"
                rel="noreferrer"
              >
                Inspect /analysis JSON
              </a>
            )}
          </div>
        </div>
      </div>

      <div className="grid-main">
        <div className="card">
          <div className="card-title">
            <span>Publish Immutable Prompt Version</span>
            <div className="row" style={{ gap: 6 }}>
              <button
                className={`btn btn-sm ${editorKind === "initial" ? "btn-secondary" : ""}`}
                onClick={() => setEditorKind("initial")}
              >
                Initial Prompt (/llms.txt)
              </button>
              <button
                className={`btn btn-sm ${editorKind === "iterate" ? "btn-secondary" : ""}`}
                onClick={() => setEditorKind("iterate")}
              >
                Iterate Prompt (/llms-iterate.txt)
              </button>
            </div>
          </div>

          {statusMsg && (
            <div
              className={`alert ${
                statusMsg.kind === "ok"
                  ? "alert-ok"
                  : statusMsg.kind === "err"
                    ? "alert-err"
                    : "alert-info"
              }`}
            >
              {statusMsg.text}
            </div>
          )}

          <div className="grid-2" style={{ gap: 10 }}>
            <div className="field">
              <label>Prompt Title *</label>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Iterative Post-Mortem Guide v2"
              />
            </div>
            <div className="field">
              <label>Changelog (why this version differs)</label>
              <input
                type="text"
                value={changelog}
                onChange={(e) => setChangelog(e.target.value)}
                placeholder="e.g. Emphasized 2-bounce shell dodge & parent sparring gate"
              />
            </div>
          </div>

          <div className="field">
            <label>
              Prompt Markdown (supports <code>{"{{BASE_URL}}"}</code> and <code>{"{{PROMPT_VERSION}}"}</code>)
            </label>
            <textarea
              className="code-editor"
              style={{ minHeight: 380 }}
              spellCheck={false}
              value={content}
              onChange={(e) => setContent(e.target.value)}
            />
          </div>

          <div className="row">
            <label className="row" style={{ gap: 6, fontSize: 13, cursor: "pointer" }}>
              <input type="checkbox" checked={activate} onChange={(e) => setActivate(e.target.checked)} />
              Promote as active <strong>{editorKind}</strong> prompt immediately
            </label>
            <button className="btn btn-primary" disabled={busy} onClick={handlePublish}>
              {busy ? "Publishing..." : `Publish ${editorKind === "iterate" ? "Iterate" : "Initial"} Version`}
            </button>
          </div>
        </div>

        <div className="card">
          <div className="card-title">
            <span>{editorKind === "iterate" ? "Iterate" : "Initial"} Prompt History</span>
            <span className="badge badge-neutral">{filteredPrompts.length} versions</span>
          </div>
          <p style={{ marginTop: 0, fontSize: 12.5, color: "var(--ink-muted)" }}>
            Each prompt kind maintains its own immutable <code>YYYYMMDD-HHMMSS</code> timeline and active version.
          </p>
          <div className="stage-list">
            {filteredPrompts.map((p) => (
              <div key={p.version} className={`stage-item ${p.isActive ? "pass" : ""}`}>
                <div className="stage-head">
                  <span className="mono">{p.version}</span>
                  <div className="row" style={{ gap: 6 }}>
                    {p.isActive && <span className="badge badge-green">ACTIVE</span>}
                    <span className="badge badge-neutral">{p.strategyCount} bots</span>
                  </div>
                </div>
                <div style={{ fontWeight: 600, fontSize: 13, marginTop: 4 }}>{p.title}</div>
                <div className="stage-msg">{p.changelog}</div>
                <div className="mono" style={{ fontSize: 11, color: "var(--ink-subtle)", marginTop: 4 }}>
                  sha256: {p.contentHash.slice(0, 12)}
                </div>
                <div className="row" style={{ gap: 6, marginTop: 8 }}>
                  <button
                    className="btn btn-sm"
                    onClick={() => {
                      setTitle(p.title);
                      setContent(p.content);
                      setStatusMsg({ kind: "info", text: `Loaded prompt ${p.version} into editor to fork.` });
                    }}
                  >
                    Load in Editor
                  </button>
                  <a
                    className="btn btn-sm"
                    href={`/api/env/${encodeURIComponent(parseRoute(window.location.pathname, window.location.search).envId)}/prompts/${encodeURIComponent(p.version)}?format=text`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Raw Text
                  </a>
                  {!p.isActive && (
                    <button
                      className="btn btn-secondary btn-sm"
                      disabled={busy}
                      onClick={() => handleActivate(p.version, p.kind)}
                    >
                      Set Active
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
