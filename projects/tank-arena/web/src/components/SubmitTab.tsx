import React, { useEffect, useState } from "react";
import type { StrategyRecord, ValidationReport } from "../../../src/shared/types";
import { api, type ApiSpec } from "../api";

interface Props {
  spec: ApiSpec | null;
  strategies: StrategyRecord[];
  onStrategiesChanged: () => void;
}

const INVALID_DEMO_CODE = `// Example intentionally violating the unified contract & security policy
const fs = require("node:fs");
function decide(state, memory) {
  return { drive: "fast", turn: NaN };
}
`;

export const SubmitTab: React.FC<Props> = ({ spec, strategies, onStrategiesChanged }) => {
  const [name, setName] = useState("");
  const [author, setAuthor] = useState("");
  const [description, setDescription] = useState("");
  const [code, setCode] = useState("");
  const [report, setReport] = useState<ValidationReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ kind: "ok" | "err" | "info"; text: string } | null>(null);
  const [copiedPrompt, setCopiedPrompt] = useState(false);

  useEffect(() => {
    if (spec && !code) {
      setCode(spec.starterTemplate);
    }
  }, [spec, code]);

  const handleValidateOnly = async () => {
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await api.validateStrategy(code);
      setReport(res.report);
      setStatusMsg({
        kind: res.report.valid ? "ok" : "err",
        text: res.report.valid
          ? "All 4 validation stages passed. This strategy complies with the unified interface and is ready to submit."
          : "Validation failed. Review the diagnostics on the right before submitting."
      });
    } catch (err) {
      setStatusMsg({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleSubmit = async () => {
    if (!name.trim()) {
      setStatusMsg({ kind: "err", text: "Please enter a strategy name before submitting." });
      return;
    }
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await api.createStrategy({
        name: name.trim(),
        author: author.trim() || "Anonymous",
        description: description.trim(),
        code
      });
      setReport(res.report);
      setStatusMsg({
        kind: "ok",
        text: res.duplicate
          ? `Identical code already registered as ${res.strategy.name} v${res.strategy.version} (deduplicated).`
          : `Submitted ${res.strategy.name} v${res.strategy.version} successfully! Ready for Arena & Tournaments.`
      });
      onStrategiesChanged();
    } catch (err) {
      const e = err as Error & { payload?: { report?: ValidationReport; error?: string } };
      if (e.payload?.report) {
        setReport(e.payload.report);
      }
      setStatusMsg({ kind: "err", text: e.payload?.error || e.message });
    } finally {
      setBusy(false);
    }
  };

  const handleCopyPrompt = async () => {
    if (!spec) return;
    try {
      await navigator.clipboard.writeText(spec.aiPrompt);
      setCopiedPrompt(true);
      window.setTimeout(() => setCopiedPrompt(false), 2000);
    } catch {
      setStatusMsg({ kind: "info", text: "Clipboard unavailable; copy the interface spec below manually." });
    }
  };

  const handleDelete = async (id: string, label: string) => {
    try {
      await api.deleteStrategy(id);
      setStatusMsg({ kind: "info", text: `Deleted custom strategy ${label}.` });
      onStrategiesChanged();
    } catch (err) {
      setStatusMsg({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    }
  };

  return (
    <div>
      <div className="grid-main">
        <div className="card">
          <div className="card-title">
            <span>Submit & Validate Strategy Code</span>
            <div className="row" style={{ gap: 6 }}>
              <button
                className="btn btn-sm"
                onClick={() => {
                  if (spec) setCode(spec.starterTemplate);
                  setReport(null);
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
                  setStatusMsg({ kind: "info", text: "Loaded invalid sample. Click Validate Code to inspect rejection." });
                }}
              >
                Test Invalid Sample
              </button>
              <button className="btn btn-secondary btn-sm" onClick={handleCopyPrompt}>
                {copiedPrompt ? "Copied AI Prompt!" : "Copy AI Prompt"}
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
              <label>Strategy Name * (same name auto-increments version)</label>
              <input
                type="text"
                placeholder="e.g. ClaudeBankShot"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div className="field">
              <label>Author / AI Model</label>
              <input
                type="text"
                placeholder="e.g. Claude / GPT / Gemini / Jingtao"
                value={author}
                onChange={(e) => setAuthor(e.target.value)}
              />
            </div>
          </div>

          <div className="field">
            <label>Notes / Strategy Summary</label>
            <input
              type="text"
              placeholder="e.g. 2-bounce mirror raycast + perpendicular shell dodge"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>

          <div className="field">
            <label>JavaScript Strategy Program (Unified Interface v1)</label>
            <textarea
              className="code-editor"
              spellCheck={false}
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
          </div>

          <div className="row">
            <button className="btn btn-secondary" disabled={busy} onClick={handleValidateOnly}>
              {busy ? "Running 4-Stage Validator..." : "Validate Code"}
            </button>
            <button className="btn btn-primary" disabled={busy} onClick={handleSubmit}>
              {busy ? "Validating & Saving..." : "Validate & Submit Strategy"}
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
                Click <strong>Validate Code</strong> to run:
                <br />1. Static security & JS syntax audit
                <br />2. Unified interface check (<code>decide(state, memory)</code>)
                <br />3. 120-tick real physics smoke simulation across 2 ricochet seeds
                <br />4. Per-tick latency budget check (&le; 8ms avg, &le; 25ms peak)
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
                  <div className="metric-box">
                    <div className="metric-val">{report.metrics.fireCount}</div>
                    <div className="metric-lbl">Shots Fired</div>
                  </div>
                </div>
              </div>
            )}
          </div>

          <div className="card">
            <div className="card-title">
              <span>Unified Strategy Interface (v1)</span>
              <span className="badge badge-blue">20 Hz · 900×630</span>
            </div>
            <p style={{ fontSize: 13, color: "var(--ink-muted)", marginTop: 0 }}>
              Every submitted strategy must define a synchronous pure-JS function <code>decide(state, memory)</code>{" "}
              (optional <code>init(meta, memory)</code>) with no network, filesystem, or timer APIs.
            </p>
            <pre className="spec-pre">{`// Input snapshot each tick (dt = 0.05s):
state = {
  tick, dt, time,
  me: { id, x, y, angle, radius: 14, alive, cooldown, activeShells, maxShells: 5 },
  enemies: [{ id, x, y, angle, radius, alive, cooldown }],
  shells: [{ id, ownerId, x, y, vx, vy, bouncesLeft, ttl }],
  arena: { width: 900, height: 630, cols: 10, rows: 7, cellSize: 90,
           walls: [{ x1, y1, x2, y2 }] },
  rules: { tankSpeed: 135, turnSpeed: 3.2, shellSpeed: 270,
           maxBounces: 3, fireCooldown: 0.35, selfDamageGrace: 0.22 }
}

// Required return value:
return { drive: -1..1, turn: -1..1, fire: true | false };`}</pre>
          </div>
        </div>
      </div>

      <div className="card">
        <div className="card-title">
          <span>Registered Strategies</span>
          <span className="badge badge-neutral">{strategies.length} total</span>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Strategy</th>
                <th>Author</th>
                <th>Validation & Speed</th>
                <th>Description</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {strategies.map((s) => (
                <tr key={s.id}>
                  <td>
                    <strong>{s.name}</strong>{" "}
                    <span className="badge badge-neutral mono">v{s.version}</span>{" "}
                    {s.isBuiltin && <span className="badge badge-blue">Built-in</span>}
                  </td>
                  <td>{s.author}</td>
                  <td className="mono" style={{ fontSize: 12 }}>
                    <span className="badge badge-green">PASS</span> avg {s.validation.metrics.avgTickMs}ms · peak{" "}
                    {s.validation.metrics.maxTickMs}ms
                  </td>
                  <td style={{ color: "var(--ink-muted)" }}>{s.description || "—"}</td>
                  <td>
                    <div className="row" style={{ gap: 6 }}>
                      <button
                        className="btn btn-sm"
                        onClick={() => {
                          setName(s.isBuiltin ? `${s.name}Custom` : s.name);
                          setAuthor(s.isBuiltin ? "" : s.author);
                          setDescription(s.description);
                          setCode(s.code);
                          setReport(s.validation);
                          setStatusMsg({
                            kind: "info",
                            text: `Loaded ${s.name} v${s.version} into editor.`
                          });
                          window.scrollTo({ top: 0, behavior: "smooth" });
                        }}
                      >
                        Load in Editor
                      </button>
                      {!s.isBuiltin && (
                        <button
                          className="btn btn-danger btn-sm"
                          onClick={() => handleDelete(s.id, `${s.name} v${s.version}`)}
                        >
                          Delete
                        </button>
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
