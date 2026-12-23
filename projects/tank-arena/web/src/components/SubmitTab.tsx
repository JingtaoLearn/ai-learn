import React, { useEffect, useRef, useState } from "react";
import type {
  GameVariant,
  PromptRecord,
  SparringReport,
  StrategyAnalysisReport,
  StrategyRecord,
  TournamentSummary,
  ValidationReport
} from "../../../src/shared/types";
import { api, envPrefix, type ApiSpec } from "../api";
import { buildClientIteratePrompt, getRelevantTournaments } from "../iteratePrompt";
import { gamePath, navigateTo } from "../router";
import { SupersededBadge, SupersededToggle } from "./StandingBadges";

interface Props {
  isCurrent: () => boolean;
  variant: GameVariant;
  spec: ApiSpec | null;
  prompts: PromptRecord[];
  strategies: StrategyRecord[];
  tournaments: TournamentSummary[];
  initialStrategyId?: string;
  onStrategiesChanged: () => void;
}

const INVALID_DEMO_CODE = `// Example intentionally violating the unified contract & security policy
const fs = require("node:fs");
function decide(state, memory) {
  return { drive: "fast", turn: NaN };
}
`;

export const SubmitTab: React.FC<Props> = ({
  isCurrent,
  variant,
  spec,
  prompts,
  strategies,
  tournaments,
  initialStrategyId,
  onStrategiesChanged
}) => {
  const [name, setName] = useState("");
  const [model, setModel] = useState("human");
  const [author, setAuthor] = useState("");
  const [agentHarness, setAgentHarness] = useState("web-ui");
  const [promptChoice, setPromptVersion] = useState("manual");
  const [parentChoice, setParentStrategyId] = useState("");
  const [tourChoice, setBasedOnTournamentId] = useState("");
  const [iterationNotes, setIterationNotes] = useState("");
  const [description, setDescription] = useState("");
  const [code, setCode] = useState("");
  const [report, setReport] = useState<ValidationReport | null>(null);
  const [sparring, setSparring] = useState<SparringReport | null>(null);
  const [analysis, setAnalysis] = useState<StrategyAnalysisReport | null>(null);
  const [busy, setBusy] = useState<false | "validate" | "sparring" | "submit" | "analyze">(false);
  const [statusMsg, setStatusMsg] = useState<{ kind: "ok" | "err" | "info"; text: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [showSuperseded, setShowSuperseded] = useState(false);

  // Interactive R2+ Iteration Prompt Builder (never blind-copies an arbitrary strategy!)
  const [showIterBuilder, setShowIterBuilder] = useState(false);
  const [builderStrategyId, setBuilderStrategyId] = useState("");
  const [builderTournamentId, setBuilderTournamentId] = useState<string>();

  const apiRoot = envPrefix();
  const customStrategies = strategies.filter((s) => !s.isBuiltin);
  const superseded = strategies.filter((s) => s.supersededBy).length;
  const listed = showSuperseded ? strategies : strategies.filter((s) => !s.supersededBy);
  const promptVersion = prompts.some((p) => p.version === promptChoice) ? promptChoice : "manual";
  const parentStrategyId = customStrategies.some((s) => s.id === parentChoice) ? parentChoice : "";
  const basedOnTournamentId = tournaments.some((t) => t.id === tourChoice) ? tourChoice : "";
  // An iteration prompt needs the base's code, which a protected benchmark never gives out.
  const iterable = customStrategies.filter((s) => !s.codeProtected);
  const builderStrategy =
    iterable.find((s) => s.id === builderStrategyId) ??
    iterable.find((s) => s.id === initialStrategyId) ??
    iterable.find((s) => s.id === parentStrategyId) ??
    iterable[0];
  const builderRelevantTours = showIterBuilder && builderStrategy
    ? getRelevantTournaments(tournaments, builderStrategy.id)
    : [];
  const builderSelectedTour = builderTournamentId === "" ? undefined
    : builderRelevantTours.find((rt) => rt.tournament.id === builderTournamentId) ?? builderRelevantTours[0];
  const builderPrompt = showIterBuilder && builderStrategy && spec?.activeIteratePromptVersion
    ? buildClientIteratePrompt(builderStrategy, builderSelectedTour)
    : "";

  // Inline metadata edit state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editModel, setEditModel] = useState("");
  const [editDesc, setEditDesc] = useState("");

  // popstate may render before the submit/delete state updates have committed.
  const carryDraftTo = useRef<string | null>(null);
  const [draftId, setDraftId] = useState<string | null>(null);
  const targetId = initialStrategyId ?? "";
  const switching = draftId !== targetId;
  const selected = strategies.find((s) => s.id === targetId);
  const hiddenSource = selected && !selected.isBuiltin && (spec?.blindMode || selected.codeProtected);
  const canRun = !busy && !switching && !!code.trim();

  useEffect(() => {
    if (!spec || !isCurrent()) return;
    if (carryDraftTo.current === targetId) {
      setDraftId(targetId);
      return;
    }
    carryDraftTo.current = null;
    if (!switching) return;
    let cancelled = false;
    const applyLoaded = (found?: StrategyRecord) => {
      if (cancelled || !isCurrent()) return;
      if (found && (found.id !== targetId || found.gameVariant !== variant)) return;
      setDraftId(targetId);
      setName(found?.name ?? "");
      setModel(found?.model ?? "human");
      setAuthor(found?.author ?? "");
      setAgentHarness(found?.agentHarness ?? "web-ui");
      setPromptVersion(found && !found.isBuiltin ? found.promptVersion : "manual");
      setParentStrategyId(found?.parentStrategyId || "");
      setBasedOnTournamentId(found?.basedOnTournamentId || "");
      setIterationNotes(found?.iterationNotes || "");
      setDescription(found?.description ?? "");
      setCode(!targetId ? spec.starterTemplate : hiddenSource ? "" : found?.code ?? "");
      setReport(hiddenSource ? null : found?.validation ?? null);
      setSparring(null);
      setAnalysis(null);
      setBuilderStrategyId("");
      setBuilderTournamentId(undefined);
      setStatusMsg(found ? {
        kind: "info",
        text: `Loaded ${found.name} R${found.iterationRound} (${found.version}) · model=${found.model} · prompt=${found.promptVersion}`
      } : targetId ? { kind: "err", text: "Strategy not found in this game." } : null);
    };

    if (!selected || hiddenSource || selected.code) {
      applyLoaded(selected);
    } else {
      api
        .getStrategy(targetId, true, spec.envId)
        .then((res) => applyLoaded(res.strategy))
        .catch(() => applyLoaded(selected));
    }
    return () => {
      cancelled = true;
    };
  }, [targetId, switching, selected, hiddenSource, spec, variant, isCurrent]);

  const handleValidateOnly = async () => {
    setBusy("validate");
    setStatusMsg(null);
    try {
      const res = await api.validateStrategy(code, variant);
      if (!isCurrent()) return;
      setReport(res.report);
      setStatusMsg({
        kind: res.report.valid ? "ok" : "err",
        text: res.report.valid
          ? "All 4 validation stages passed. You can run Sparring Benchmark or Submit."
          : "Validation failed. Review the diagnostics on the right."
      });
    } catch (err) {
      if (isCurrent()) setStatusMsg({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleSparring = async () => {
    setBusy("sparring");
    setStatusMsg(null);
    try {
      const res = await api.runSparring({ gameVariant: variant, code, seeds: [101, 202], swapSeats: true });
      if (!isCurrent()) return;
      setReport(res.report.validation);
      setSparring(res.report);
      setStatusMsg({
        kind: "ok",
        text: `Sparring complete (${res.report.truncated ? `${res.report.totalGames} of ${res.report.requestedGames} games before the time limit` : `${res.report.totalGames} games`}, ephemeral, not saved to leaderboard): Win Rate ${res.report.winRate}%, Self-Kills ${res.report.selfKills}, Ricochet Kills ${res.report.ricochetKills}.`
      });
    } catch (err) {
      if (!isCurrent()) return;
      const e = err as Error & { payload?: { report?: ValidationReport; error?: string } };
      if (e.payload?.report) setReport(e.payload.report);
      setStatusMsg({ kind: "err", text: e.payload?.error || e.message });
    } finally {
      setBusy(false);
    }
  };

  const handleSubmit = async () => {
    if (!name.trim()) {
      setStatusMsg({ kind: "err", text: "Please enter a strategy name before submitting." });
      return;
    }
    if (!model.trim()) {
      setStatusMsg({ kind: "err", text: "Please specify the AI model (or 'human')." });
      return;
    }
    setBusy("submit");
    setStatusMsg(null);
    try {
      const res = await api.createStrategy({
        gameVariant: variant,
        name: name.trim(),
        model: model.trim(),
        author: author.trim() || "Anonymous",
        agentHarness: agentHarness.trim() || "web-ui",
        promptVersion: promptVersion.trim() || "manual",
        parentStrategyId: parentStrategyId || undefined,
        basedOnTournamentId: basedOnTournamentId || undefined,
        iterationNotes: iterationNotes.trim() || undefined,
        description: description.trim(),
        code
      });
      if (!isCurrent()) return;
      carryDraftTo.current = res.strategy.id;
      setReport(res.report);
      setStatusMsg({
        kind: "ok",
        text: res.duplicate
          ? `Identical code already registered as ${res.strategy.name} R${res.strategy.iterationRound} (${res.strategy.version}).`
          : `Submitted ${res.strategy.name} R${res.strategy.iterationRound} (${res.strategy.version}) · model=${res.strategy.model} · prompt=${res.strategy.promptVersion}.`
      });
      onStrategiesChanged();
      navigateTo(gamePath(variant, `submit?strategy=${res.strategy.id}`));
    } catch (err) {
      if (!isCurrent()) return;
      const e = err as Error & { payload?: { report?: ValidationReport; error?: string } };
      if (e.payload?.report) setReport(e.payload.report);
      setStatusMsg({ kind: "err", text: e.payload?.error || e.message });
    } finally {
      setBusy(false);
    }
  };

  const handleCopyBootstrap = async () => {
    if (!isCurrent() || !spec?.activePromptVersion || !spec.bootstrapPrompt.trim()) return;
    try {
      await navigator.clipboard.writeText(spec.bootstrapPrompt);
      if (!isCurrent()) return;
      setCopiedKey("boot");
      window.setTimeout(() => setCopiedKey(null), 2000);
    } catch {
      if (isCurrent()) setStatusMsg({ kind: "info", text: "Visit /prompts to view and copy the Round 1 prompt." });
    }
  };

  const handleToggleIterBuilder = () => {
    if (iterable.length === 0) {
      setStatusMsg({
        kind: "info",
        text: "Submit at least one Round 1 strategy first before creating a Round 2+ iteration prompt."
      });
      return;
    }
    setShowIterBuilder((v) => !v);
  };

  const handleCopyBuilderPrompt = async () => {
    if (!builderPrompt || !isCurrent()) return;
    try {
      await navigator.clipboard.writeText(builderPrompt);
      if (!isCurrent()) return;
      setCopiedKey("builder-r2");
      setStatusMsg({
        kind: "ok",
        text: `Copied R2+ prompt — Base: "${builderStrategy.name}" R${builderStrategy.iterationRound} (${builderStrategy.version}, ${builderStrategy.model}) · Scope: ${
          builderSelectedTour
            ? `Tournament "${builderSelectedTour.tournament.name}" (${builderSelectedTour.games} games)`
            : "All recorded matches"
        }.`
      });
      window.setTimeout(() => setCopiedKey(null), 2000);
    } catch {
      if (isCurrent()) setStatusMsg({ kind: "info", text: "Clipboard unavailable; copy the preview text manually." });
    }
  };

  const handleSaveEdit = async (id: string) => {
    try {
      await api.updateStrategy(id, {
        name: editName.trim(),
        model: editModel.trim(),
        description: editDesc.trim()
      });
      if (!isCurrent()) return;
      setEditingId(null);
      setStatusMsg({ kind: "ok", text: "Updated strategy metadata (code & version preserved)." });
      onStrategiesChanged();
    } catch (err) {
      if (isCurrent()) setStatusMsg({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleAnalyze = async (id: string) => {
    setBusy("analyze");
    setStatusMsg(null);
    try {
      const res = await api.getStrategyAnalysis(id);
      if (!isCurrent()) return;
      setAnalysis(res.analysis);
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (err) {
      if (isCurrent()) setStatusMsg({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleCopyIterate = async (s: StrategyRecord) => {
    const rel = getRelevantTournaments(tournaments, s.id);
    const latestTour = rel[0] || null;
    const text = buildClientIteratePrompt(s, latestTour);
    if (!text || !spec?.activeIteratePromptVersion || !isCurrent()) return;
    try {
      await navigator.clipboard.writeText(text);
      if (!isCurrent()) return;
      setCopiedKey(`iter-${s.id}`);
      setStatusMsg({
        kind: "ok",
        text: `Copied R2+ prompt — Base: "${s.name}" R${s.iterationRound} (${s.version}, ${s.model}) · Scope: ${
          latestTour
            ? `Tournament "${latestTour.tournament.name}" (${latestTour.games} games)`
            : "All recorded matches"
        }.`
      });
      window.setTimeout(() => setCopiedKey(null), 2000);
    } catch {
      if (isCurrent()) setStatusMsg({ kind: "info", text: "Visit /prompts to copy the iteration prompt." });
    }
  };

  const handleDelete = async (id: string, label: string) => {
    try {
      await api.deleteStrategy(id);
      if (!isCurrent()) return;
      setStatusMsg({ kind: "info", text: `Deleted custom strategy ${label}.` });
      if (id === initialStrategyId) carryDraftTo.current = "";
      onStrategiesChanged();
      if (id === initialStrategyId) navigateTo(gamePath(variant, "submit"));
    } catch (err) {
      if (isCurrent()) setStatusMsg({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    }
  };

  return (
    <div>
      <div className="grid-main">
        <div className="card">
          <div className="card-title">
            <span>Submit, Validate &amp; Spar Strategy Code</span>
            <div className="row" style={{ gap: 6 }}>
              <button
                className="btn btn-sm"
                onClick={() => {
                  if (spec) setCode(spec.starterTemplate);
                  setReport(null);
                  setSparring(null);
                  setStatusMsg(null);
                }}
              >
                Load Template
              </button>
              <button
                className="btn btn-sm"
                onClick={() => {
                  setCode(INVALID_DEMO_CODE);
                  setReport(null);
                  setSparring(null);
                  setStatusMsg({ kind: "info", text: "Loaded invalid sample. Click Validate Code to inspect rejection." });
                }}
              >
                Test Invalid Sample
              </button>
              <button
                className="btn btn-secondary btn-sm"
                disabled={!spec?.activePromptVersion || !spec.bootstrapPrompt.trim()}
                onClick={handleCopyBootstrap}
              >
                {copiedKey === "boot" ? "Copied R1!" : "Copy R1 Prompt (Initial)"}
              </button>
              <button className="btn btn-secondary btn-sm" onClick={handleToggleIterBuilder}>
                {showIterBuilder ? "Hide R2+ Builder" : "Build R2+ Prompt (Iterate)"}
              </button>
            </div>
          </div>

          {showIterBuilder && builderStrategy && (
            <div className="alert alert-info" style={{ marginBottom: 14 }}>
              <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
                <strong>Round 2+ Iteration Prompt Builder (Explicit Base Version &amp; Match Scope)</strong>
                <button className="btn btn-sm" onClick={() => setShowIterBuilder(false)}>
                  Close
                </button>
              </div>
              <div className="grid-2" style={{ gap: 8, marginBottom: 8 }}>
                <div className="field" style={{ marginBottom: 0 }}>
                  <label>Base Strategy (Exact Version)</label>
                  <select value={builderStrategy.id} onChange={(e) => {
                    setBuilderStrategyId(e.target.value);
                    setBuilderTournamentId(undefined);
                  }}>
                    {iterable.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} R{s.iterationRound} · {s.version} [{s.model}] · {s.author}{s.supersededBy ? " · superseded" : ""}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="field" style={{ marginBottom: 0 }}>
                  <label>Allowed Match Scope ({builderRelevantTours.length} tournaments played)</label>
                  <select value={builderSelectedTour?.tournament.id || ""} onChange={(e) => setBuilderTournamentId(e.target.value)}>
                    <option value="">All recorded matches of this strategy</option>
                    {builderRelevantTours.map((rt) => (
                      <option key={rt.tournament.id} value={rt.tournament.id}>
                        {rt.tournament.name} ({rt.rank} · {rt.wdl} · {rt.games}g)
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <pre className="spec-pre" style={{ whiteSpace: "pre-wrap", marginTop: 4 }}>
                {builderPrompt}
              </pre>
              <div className="row" style={{ marginTop: 8 }}>
                <button className="btn btn-primary btn-sm" disabled={!builderPrompt} onClick={handleCopyBuilderPrompt}>
                  {copiedKey === "builder-r2" ? "Copied Tailored R2+ Prompt!" : "Copy Tailored R2+ Prompt"}
                </button>
                <a
                  className="btn btn-sm"
                  href={`${apiRoot}/strategies/${encodeURIComponent(builderStrategy.id)}/analysis${builderSelectedTour ? `?tournamentId=${encodeURIComponent(builderSelectedTour.tournament.id)}` : ""}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  Inspect /analysis JSON
                </a>
              </div>
            </div>
          )}

          {hiddenSource && (switching || !code.trim()) && (
            <div className="alert alert-info">
              {selected?.codeProtected
                ? "Code hidden — Auto Eval benchmark. It plays in matches, tournaments and sparring, but its source stays private."
                : "Source code is hidden in blind mode."}{" "}
              Paste your own code or load the template to continue.
            </div>
          )}
          {!switching && statusMsg && (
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
              <label>Strategy Name * (version auto-stamped YYYYMMDD-HHMMSS)</label>
              <input
                type="text"
                placeholder="e.g. MirrorBankHunter"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div className="field">
              <label>AI Model * (e.g. claude-opus-4-6 / gpt-5.4 / human)</label>
              <input
                type="text"
                placeholder="e.g. claude-opus-4-6"
                value={model}
                onChange={(e) => setModel(e.target.value)}
              />
            </div>
          </div>

          <div className="grid-2" style={{ gap: 10 }}>
            <div className="field">
              <label>Prompt Version * (tracks prompt impact on leaderboard)</label>
              <select value={promptVersion} onChange={(e) => setPromptVersion(e.target.value)}>
                <option value="manual">manual (hand-written / custom)</option>
                {prompts.map((p) => (
                  <option key={p.version} value={p.version}>
                    {p.version} {p.isActive ? "(Active)" : ""} — {p.title}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>Author &amp; Harness</label>
              <div className="row" style={{ gap: 6 }}>
                <input
                  type="text"
                  style={{ flex: 1 }}
                  placeholder="Author (e.g. Jingtao)"
                  value={author}
                  onChange={(e) => setAuthor(e.target.value)}
                />
                <input
                  type="text"
                  style={{ width: 130 }}
                  placeholder="web-ui / cli"
                  value={agentHarness}
                  onChange={(e) => setAgentHarness(e.target.value)}
                />
              </div>
            </div>
          </div>

          <div className="grid-2" style={{ gap: 10 }}>
            <div className="field">
              <label>Parent Strategy (optional — links R1 → R2 → R3 lineage)</label>
              <select value={parentStrategyId} onChange={(e) => setParentStrategyId(e.target.value)}>
                <option value="">None (Round 1 · Initial Build)</option>
                {strategies
                  .filter((s) => !s.isBuiltin)
                  .map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} R{s.iterationRound} [{s.model}] ({s.version}){s.supersededBy ? " · superseded" : ""}
                    </option>
                  ))}
              </select>
            </div>
            <div className="field">
              <label>Based on Tournament (optional)</label>
              <select value={basedOnTournamentId} onChange={(e) => setBasedOnTournamentId(e.target.value)}>
                <option value="">None</option>
                {tournaments.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} ({t.completedMatches} games)
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid-2" style={{ gap: 10 }}>
            <div className="field">
              <label>Algorithm Notes</label>
              <input
                type="text"
                placeholder="e.g. 2-bounce mirror raycast + perpendicular shell dodge"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>
            <div className="field">
              <label>Iteration Changes (for R2+)</label>
              <input
                type="text"
                placeholder="e.g. Fixed corner self-kill & added 1-bounce dodge"
                value={iterationNotes}
                onChange={(e) => setIterationNotes(e.target.value)}
              />
            </div>
          </div>

          <div className="field">
            <label>JavaScript Strategy Program (Unified Interface v1)</label>
            <textarea
              className="code-editor"
              spellCheck={false}
              disabled={switching}
              value={switching ? "" : code}
              onChange={(e) => setCode(e.target.value)}
            />
          </div>

          <div className="row">
            <button className="btn btn-secondary" disabled={!canRun} onClick={handleValidateOnly}>
              {busy === "validate" ? "Validating..." : "Validate Code"}
            </button>
            <button className="btn" disabled={!canRun} onClick={handleSparring}>
              {busy === "sparring" ? "Sparring vs Built-ins..." : "Run Sparring Benchmark"}
            </button>
            <button className="btn btn-primary" disabled={!canRun} onClick={handleSubmit}>
              {busy === "submit" ? "Submitting..." : "Validate & Submit Strategy"}
            </button>
          </div>
        </div>

        <div>
          <div className="card">
            <div className="card-title">
              <span>4-Stage Validation Report</span>
              {report ? (
                <span className={`badge ${report.valid ? "badge-green" : "badge-red"}`}>
                  {report.valid ? "VALID · READY" : "REJECTED"}
                </span>
              ) : (
                <span className="badge badge-neutral">Not Run Yet</span>
              )}
            </div>

            {!report ? (
              <p style={{ color: "var(--ink-muted)", fontSize: 13, margin: 0 }}>
                Click <strong>Validate Code</strong> to run all 4 contract checks, or{" "}
                <strong>Run Sparring Benchmark</strong> to test your strategy against built-in bots without saving to
                the leaderboard.
              </p>
            ) : (
              <div>
                <div className="stage-list">
                  {report.stages.map((st) => (
                    <div key={st.stage} className={`stage-item ${st.passed ? "pass" : "fail"}`}>
                      <div className="stage-head">
                        <span>{st.label}</span>
                        <span className={`badge ${st.passed ? "badge-green" : "badge-red"}`}>
                          {st.passed ? "PASS" : "FAIL"}
                        </span>
                      </div>
                      <div className="stage-msg">{st.message}</div>
                      {st.details && st.details.length > 1 && (
                        <ul className="stage-details">
                          {st.details.map((d, i) => (
                            <li key={i}>{d}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  ))}
                </div>

                <div className="metrics-strip">
                  <div className="metric-box">
                    <div className="metric-val">{report.metrics.ticksSimulated}</div>
                    <div className="metric-lbl">Smoke Ticks</div>
                  </div>
                  <div className="metric-box">
                    <div className="metric-val">{report.metrics.avgTickMs}ms</div>
                    <div className="metric-lbl">Avg Tick</div>
                  </div>
                  <div className="metric-box">
                    <div className="metric-val">{report.metrics.maxTickMs}ms</div>
                    <div className="metric-lbl">Peak Tick</div>
                  </div>
                  {report.metrics.latency && (
                    <>
                      <div className="metric-box">
                        <div className="metric-val">{report.metrics.latency.p95Ms}ms</div>
                        <div className="metric-lbl">p95 Decision</div>
                      </div>
                      <div className="metric-box">
                        <div className="metric-val">{report.metrics.latency.estimatedStalledTicks}</div>
                        <div className="metric-lbl">
                          Est. Stalled Ticks ({(report.metrics.latency.stallFraction * 100).toFixed(1)}%)
                        </div>
                      </div>
                    </>
                  )}
                  <div className="metric-box">
                    <div className="metric-val">{report.metrics.fireCount}</div>
                    <div className="metric-lbl">Shots Fired</div>
                  </div>
                </div>
              </div>
            )}
          </div>

          {sparring && (
            <div className="card">
              <div className="card-title">
                <span>Ephemeral Sparring Diagnostics</span>
                <span className="badge badge-blue mono">Score {sparring.winRate}%</span>
              </div>
              <div className="metrics-strip" style={{ marginTop: 0, marginBottom: 10 }}>
                <div className="metric-box">
                  <div className="metric-val">
                    {sparring.wins}-{sparring.draws}-{sparring.losses}
                  </div>
                  <div className="metric-lbl">W-D-L</div>
                </div>
                <div className="metric-box">
                  <div className="metric-val">{sparring.ricochetKills}</div>
                  <div className="metric-lbl">Bank Kills</div>
                </div>
                <div className="metric-box">
                  <div className="metric-val">{sparring.selfKills}</div>
                  <div className="metric-lbl">Self-Kills</div>
                </div>
                <div className="metric-box">
                  <div className="metric-val">{sparring.avgTickMs}ms</div>
                  <div className="metric-lbl">Avg Tick</div>
                </div>
              </div>
              <div className="event-feed" style={{ maxHeight: 200 }}>
                {sparring.matches.map((m, i) => (
                  <div key={i} className="event-row">
                    <span
                      className={`badge ${
                        m.outcome === "win" ? "badge-green" : m.outcome === "loss" ? "badge-red" : "badge-amber"
                      }`}
                      style={{ marginRight: 6 }}
                    >
                      {m.outcome.toUpperCase()}
                    </span>
                    <strong>vs {m.opponentName}</strong> <span className="mono">(seed #{m.seed})</span> — {m.summary}
                  </div>
                ))}
              </div>
            </div>
          )}

          {analysis && (
            <div className="card">
              <div className="card-title">
                <span>
                  Post-Mortem: {analysis.strategy.name} R{analysis.strategy.iterationRound}
                </span>
                <button className="btn btn-sm" onClick={() => setAnalysis(null)}>
                  Close
                </button>
              </div>
              <p className="muted" style={{ marginTop: 0 }}>
                {analysis.scope.eligibleMatches ?? analysis.scope.matchesAnalyzed} rated matches
                {analysis.scope.truncated
                  ? `; replay diagnostics cover the newest ${analysis.scope.matchesAnalyzed}`
                  : ""}
                {analysis.scope.excludedMatches > 0
                  ? `; ${analysis.scope.excludedMatches} self-play records excluded`
                  : ""}
                .
              </p>
              <div className="metrics-strip" style={{ marginTop: 0, marginBottom: 10 }}>
                <div className="metric-box">
                  <div className="metric-val">
                    {analysis.summary.wins}-{analysis.summary.draws}-{analysis.summary.losses}
                  </div>
                  <div className="metric-lbl">W-D-L ({analysis.summary.winRate}%)</div>
                </div>
                <div className="metric-box">
                  <div className="metric-val">{analysis.summary.ricochetKills}</div>
                  <div className="metric-lbl">Bank Kills</div>
                </div>
                <div className="metric-box">
                  <div className="metric-val">{analysis.summary.deathsByRicochet}</div>
                  <div className="metric-lbl">Died to Bank</div>
                </div>
                <div className="metric-box">
                  <div className="metric-val">{analysis.summary.selfKills}</div>
                  <div className="metric-lbl">Self-Kills</div>
                </div>
              </div>
              {analysis.byOpponent.length > 0 && (
                <div style={{ marginBottom: 10 }}>
                  <div style={{ fontSize: 12, fontWeight: 700, color: "var(--ink-muted)", marginBottom: 4 }}>
                    Toughest Rivals (Lowest Score %)
                  </div>
                  <div className="event-feed" style={{ maxHeight: 120 }}>
                    {analysis.byOpponent.map((o) => (
                      <div key={o.opponentId} className="event-row mono">
                        <strong>{o.opponentName}</strong> [{o.opponentModel}]: {o.wins}-{o.draws}-{o.losses} ({o.winRate}%)
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {analysis.sampleLossesAndDraws.length > 0 && (
                <div>
                  <div style={{ fontSize: 12, fontWeight: 700, color: "var(--ink-muted)", marginBottom: 4 }}>
                    Recent Losses &amp; Draws (Click to Watch)
                  </div>
                  <div className="event-feed" style={{ maxHeight: 150 }}>
                    {analysis.sampleLossesAndDraws.slice(0, 6).map((m) => (
                      <div key={m.matchId} className="event-row row" style={{ justifyContent: "space-between" }}>
                        <span>
                          <strong>{m.outcome.toUpperCase()}</strong>: {m.cause}
                        </span>
                        <a
                          className="btn btn-sm"
                          href={gamePath(variant, `matches/${m.matchId}`)}
                          onClick={(e) => {
                            e.preventDefault();
                            navigateTo(gamePath(variant, `matches/${m.matchId}`));
                          }}
                        >
                          Watch
                        </a>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="card">
            <div className="card-title">
              <span>Agent API Endpoints</span>
              <a
                className="btn btn-sm"
                href={gamePath(variant, "prompts")}
                onClick={(e) => {
                  e.preventDefault();
                  navigateTo(gamePath(variant, "prompts"));
                }}
              >
                Manage Prompts
              </a>
            </div>
            <pre className="spec-pre">{`GET  ${apiRoot}/games/${variant}/llms.txt          # Round 1 initial prompt
GET  ${apiRoot}/games/${variant}/llms-iterate.txt  # Round 2+ iterate prompt
GET  ${apiRoot}/strategies/:id/analysis            # Post-mortem diagnostics
POST ${apiRoot}/strategies/validate                # 4-stage check (no save)
POST ${apiRoot}/strategies/sparring                # Spar vs any rival IDs
POST ${apiRoot}/strategies                         # Submit (gameVariant="${variant}")
PATCH ${apiRoot}/strategies/:id                    # Fix name/model metadata`}</pre>
          </div>
        </div>
      </div>

      <div className="card">
        <div className="card-title">
          <span>Registered Strategies</span>
          <div className="row" style={{ gap: 6 }}>
            <span className="badge badge-neutral">{strategies.length} total</span>
            <SupersededToggle count={superseded} shown={showSuperseded} onToggle={() => setShowSuperseded(!showSuperseded)} />
          </div>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Strategy &amp; Version</th>
                <th>Model</th>
                <th>Prompt Version</th>
                <th>Speed</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {listed.map((s) => (
                <tr key={s.id} className={s.supersededBy ? "superseded" : undefined}>
                  <td>
                    {editingId === s.id ? (
                      <div className="row" style={{ gap: 6 }}>
                        <input
                          type="text"
                          style={{ width: 150 }}
                          value={editName}
                          onChange={(e) => setEditName(e.target.value)}
                          placeholder="Name"
                        />
                        <input
                          type="text"
                          style={{ width: 170 }}
                          value={editDesc}
                          onChange={(e) => setEditDesc(e.target.value)}
                          placeholder="Description"
                        />
                      </div>
                    ) : (
                      <div className="name-wrap" style={{ minWidth: 190 }}>
                        <strong title={s.name}>{s.name}</strong>{" "}
                        {!s.isBuiltin && (
                          <span className={`badge ${s.iterationRound > 1 ? "badge-green" : "badge-amber"} mono`}>
                            R{s.iterationRound}
                          </span>
                        )}{" "}
                        <span className="badge badge-neutral mono">{s.version}</span>{" "}
                        {s.isBuiltin && <span className="badge badge-blue">Built-in</span>}
                        {s.codeProtected && (
                          <span className="badge badge-blue" title="Auto Eval benchmark: code hidden, cannot be edited or deleted">
                            Benchmark · code hidden
                          </span>
                        )}
                        {s.supersededBy && (
                          <SupersededBadge version={strategies.find((p) => p.id === s.supersededBy)?.version} />
                        )}
                        {s.parentStrategyId && (() => {
                          const parent = strategies.find((p) => p.id === s.parentStrategyId);
                          const srcTour = s.basedOnTournamentId
                            ? tournaments.find((t) => t.id === s.basedOnTournamentId)
                            : null;
                          return (
                            <div style={{ fontSize: 11.5, color: "var(--ink-muted)", marginTop: 2 }}>
                              ↳ from{" "}
                              <a
                                href={gamePath(variant, `submit?strategy=${s.parentStrategyId}`)}
                                onClick={(e) => {
                                  e.preventDefault();
                                  navigateTo(gamePath(variant, `submit?strategy=${s.parentStrategyId}`));
                                }}
                              >
                                {parent ? `${parent.name} R${parent.iterationRound} (${parent.version})` : s.parentStrategyId}
                              </a>
                              {s.basedOnTournamentId && (
                                <>
                                  {" · on "}
                                  <a
                                    href={gamePath(variant, `tournaments/${s.basedOnTournamentId}`)}
                                    onClick={(e) => {
                                      e.preventDefault();
                                      navigateTo(gamePath(variant, `tournaments/${s.basedOnTournamentId}`));
                                    }}
                                  >
                                    {srcTour ? srcTour.name : s.basedOnTournamentId}
                                  </a>
                                </>
                              )}
                            </div>
                          );
                        })()}
                        {s.description && (
                          <div style={{ fontSize: 12, color: "var(--ink-muted)" }}>{s.description}</div>
                        )}
                        {s.iterationNotes && (
                          <div style={{ fontSize: 11.5, color: "var(--green)" }}>
                            Iterated: {s.iterationNotes}
                          </div>
                        )}
                      </div>
                    )}
                  </td>
                  <td className="mono" style={{ fontSize: 12 }}>
                    {editingId === s.id ? (
                      <input
                        type="text"
                        style={{ width: 150 }}
                        value={editModel}
                        onChange={(e) => setEditModel(e.target.value)}
                        placeholder="Model ID"
                      />
                    ) : (
                      <>
                        {s.model}
                        <div style={{ fontSize: 11, color: "var(--ink-subtle)" }}>
                          {s.author} · {s.agentHarness}
                        </div>
                      </>
                    )}
                  </td>
                  <td className="mono" style={{ fontSize: 12 }}>
                    <span className="badge badge-neutral">{s.promptVersion}</span>
                  </td>
                  <td className="mono" style={{ fontSize: 12 }}>
                    <span className="badge badge-green">PASS</span> {s.validation.metrics.avgTickMs}ms
                  </td>
                  <td>
                    <div className="row" style={{ gap: 6 }}>
                      {editingId === s.id ? (
                        <>
                          <button className="btn btn-primary btn-sm" onClick={() => handleSaveEdit(s.id)}>
                            Save
                          </button>
                          <button className="btn btn-sm" onClick={() => setEditingId(null)}>
                            Cancel
                          </button>
                        </>
                      ) : (
                        <>
                          <a
                            className="btn btn-sm"
                            href={gamePath(variant, `submit?strategy=${s.id}`)}
                            onClick={(e) => {
                              e.preventDefault();
                              navigateTo(gamePath(variant, `submit?strategy=${s.id}`));
                              window.scrollTo({ top: 0, behavior: "smooth" });
                            }}
                          >
                            Load
                          </a>
                          <button
                            className="btn btn-sm"
                            disabled={Boolean(busy)}
                            onClick={() => handleAnalyze(s.id)}
                          >
                            Analyze
                          </button>
                          {!s.isBuiltin && !s.codeProtected && (
                            <>
                              <button
                                className="btn btn-secondary btn-sm"
                                disabled={!spec?.activeIteratePromptVersion}
                                onClick={() => handleCopyIterate(s)}
                              >
                                {copiedKey === `iter-${s.id}` ? "Copied!" : "Copy Iterate"}
                              </button>
                              <button
                                className="btn btn-sm"
                                onClick={() => {
                                  setEditingId(s.id);
                                  setEditName(s.name);
                                  setEditModel(s.model);
                                  setEditDesc(s.description);
                                }}
                              >
                                Edit Meta
                              </button>
                              <button
                                className="btn btn-danger btn-sm"
                                onClick={() => handleDelete(s.id, `${s.name} (${s.version})`)}
                              >
                                Delete
                              </button>
                            </>
                          )}
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
