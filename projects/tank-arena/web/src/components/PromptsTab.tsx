import React, { useEffect, useState } from "react";
import type { PromptRecord } from "../../../src/shared/types";
import { api } from "../api";

interface Props {
  prompts: PromptRecord[];
  activeVersion: string;
  llmsTxtUrl: string;
  bootstrapPrompt: string;
  onPromptsChanged: () => void;
}

export const PromptsTab: React.FC<Props> = ({
  prompts,
  activeVersion,
  llmsTxtUrl,
  bootstrapPrompt,
  onPromptsChanged
}) => {
  const [title, setTitle] = useState("");
  const [changelog, setChangelog] = useState("");
  const [content, setContent] = useState("");
  const [activate, setActivate] = useState(true);
  const [busy, setBusy] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<{ kind: "ok" | "err" | "info"; text: string } | null>(null);

  useEffect(() => {
    if (prompts.length > 0 && !content) {
      const current = prompts.find((p) => p.isActive) || prompts[0];
      setTitle(current.title);
      setContent(current.content);
    }
  }, [prompts, content]);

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
        title: title.trim(),
        changelog: changelog.trim() || "Updated agent instructions",
        content,
        activate
      });
      setChangelog("");
      setStatusMsg({
        kind: "ok",
        text: `Published immutable prompt version ${res.prompt.version}${res.prompt.isActive ? " (now active)" : ""}.`
      });
      onPromptsChanged();
    } catch (err) {
      setStatusMsg({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleActivate = async (version: string) => {
    setBusy(true);
    setStatusMsg(null);
    try {
      await api.activatePrompt(version);
      setStatusMsg({ kind: "ok", text: `Prompt version ${version} is now active on /llms.txt and /api/prompts/latest.` });
      onPromptsChanged();
    } catch (err) {
      setStatusMsg({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <div className="card">
        <div className="card-title">
          <span>AI Agent Quickstart (Stable Entry Prompt)</span>
          <span className="badge badge-green mono">Active: {activeVersion || "—"}</span>
        </div>
        <p style={{ marginTop: 0, color: "var(--ink-muted)", fontSize: 13.5 }}>
          Paste this short instruction into any AI coding session (Claude Code, Codex CLI, Gemini CLI, Cursor, etc.).
          The agent fetches the live prompt directly from <code>/llms.txt</code>, develops locally, validates, spars
          against built-in bots, confirms name &amp; model with you, and submits with the exact{" "}
          <code>promptVersion</code>.
        </p>

        <pre className="spec-pre" style={{ whiteSpace: "pre-wrap" }}>
          {bootstrapPrompt}
        </pre>

        <div className="row" style={{ marginTop: 10 }}>
          <button className="btn btn-primary btn-sm" onClick={() => copyText("boot", bootstrapPrompt)}>
            {copiedKey === "boot" ? "Copied Entry Prompt!" : "Copy Entry Prompt"}
          </button>
          <a className="btn btn-sm" href={llmsTxtUrl} target="_blank" rel="noreferrer">
            Open /llms.txt
          </a>
          <a className="btn btn-sm" href="/api/prompts/latest" target="_blank" rel="noreferrer">
            Open /api/prompts/latest (JSON)
          </a>
        </div>
      </div>

      <div className="grid-main">
        <div className="card">
          <div className="card-title">
            <span>Publish New Immutable Prompt Version</span>
            <span className="badge badge-blue mono">Format: YYYYMMDD-HHMMSS</span>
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
                placeholder="e.g. Ricochet Guide + Mirror Bank-Shot Hints"
              />
            </div>
            <div className="field">
              <label>Changelog (why this version differs)</label>
              <input
                type="text"
                value={changelog}
                onChange={(e) => setChangelog(e.target.value)}
                placeholder="e.g. Added 2-bounce self-damage check & sparring target"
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
              Promote as active prompt immediately
            </label>
            <button className="btn btn-primary" disabled={busy} onClick={handlePublish}>
              {busy ? "Publishing..." : "Publish New Version"}
            </button>
          </div>
        </div>

        <div className="card">
          <div className="card-title">
            <span>Prompt Version History</span>
            <span className="badge badge-neutral">{prompts.length} versions</span>
          </div>
          <p style={{ marginTop: 0, fontSize: 12.5, color: "var(--ink-muted)" }}>
            Prompt versions are immutable once published so historical benchmark comparisons remain fair and reproducible.
          </p>
          <div className="stage-list">
            {prompts.map((p) => (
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
                    href={`/api/prompts/${encodeURIComponent(p.version)}?format=text`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Raw Text
                  </a>
                  {!p.isActive && (
                    <button
                      className="btn btn-secondary btn-sm"
                      disabled={busy}
                      onClick={() => handleActivate(p.version)}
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
