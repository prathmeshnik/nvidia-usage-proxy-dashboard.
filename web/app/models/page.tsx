"use client";

import { useEffect, useMemo, useState } from "react";
import { fetchDashboard, fetchModels, type BreakdownRow } from "@/lib/api";
import Sidebar from "@/components/Sidebar";
import { useAuth } from "@/components/AuthProvider";

const fmt = (n: number) => new Intl.NumberFormat().format(Math.round(n));
const fmt1 = (n: number) => n.toFixed(1);
const fmtMs = (n: number) => (n >= 1000 ? `${fmt1(n / 1000)}s` : `${Math.round(n)}ms`);

function displayName(id: string): string {
  const last = id.split("/").pop() ?? id;
  return last
    .replace(/[-_]+/g, " ")
    .replace(/(^|\s)(\w)/g, (_, sp: string, ch: string) => sp + ch.toUpperCase());
}

type ModelType = "Chat" | "Embedding" | "Vision" | "Transcription";

function modelType(id: string): ModelType {
  const s = id.toLowerCase();
  if (s.includes("whisper") || s.includes("transcri") || s.includes("audio")) return "Transcription";
  if (s.includes("embed")) return "Embedding";
  if (s.includes("-vl") || s.includes("vision") || s.includes("multimodal") || s.includes("omni")) return "Vision";
  return "Chat";
}

function publisher(id: string): string {
  const prefix = id.split("/")[0];
  return prefix && prefix !== id ? prefix : "—";
}

const TYPES: (ModelType | "All")[] = ["All", "Chat", "Embedding", "Vision", "Transcription"];

export default function ModelsPage() {
  const { token, signOut } = useAuth();
  const [models, setModels] = useState<string[] | null>(null);
  const [usage, setUsage] = useState<Map<string, BreakdownRow>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [typeFilter, setTypeFilter] = useState<ModelType | "All">("All");
  const [selected, setSelected] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    if (!token) return;
    fetchModels(token)
      .then((m) => { setModels(m); setError(null); })
      .catch((e: unknown) => {
        if (e instanceof Error && e.message === "unauthorized") {
          void signOut();
        } else {
          setError(e instanceof Error ? e.message : "Failed to load models.");
        }
      });
    fetchDashboard(token, "all")
      .then((d) => setUsage(new Map(d.byModel.map((r) => [r.model ?? "", r]))))
      .catch(() => { /* usage column is best-effort */ });
  }, [token, signOut]);

  useEffect(() => {
    if (!selected) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setSelected(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selected]);

  const counts = useMemo(() => {
    const map = new Map<string, number>();
    for (const m of models ?? []) {
      const t = modelType(m);
      map.set(t, (map.get(t) ?? 0) + 1);
    }
    return map;
  }, [models]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (models ?? [])
      .filter((m) => (typeFilter === "All" || modelType(m) === typeFilter) && m.toLowerCase().includes(q))
      .sort((a, b) => {
        const ua = usage.get(a);
        const ub = usage.get(b);
        const tokens = (ub?.tokens ?? 0) - (ua?.tokens ?? 0);
        if (tokens !== 0) return tokens;
        const reqs = (ub?.requests ?? 0) - (ua?.requests ?? 0);
        if (reqs !== 0) return reqs;
        return a.localeCompare(b);
      });
  }, [models, usage, query, typeFilter]);

  const selectedUsage = selected ? usage.get(selected) : undefined;

  return (
    <main className="wrap">
      <Sidebar />
      <div className="main-col">
        <header className="page-head">
          <div>
            <h1 className="page-title">Models</h1>
            <p className="muted page-sub">Everything NVIDIA currently serves on your key, via the proxy’s cached catalog.</p>
          </div>
        </header>

        <section className="panel">
          <div className="models-head">
            <div>
              <h2>{models ? `${filtered.length} of ${models.length} models` : "Models"}</h2>
              <p className="muted models-sort-note">Sorted by most popular (token usage first)</p>
            </div>
            <input
              className="search-input"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search models…"
              aria-label="Search models"
            />
          </div>
          <div className="type-filters" role="group" aria-label="Filter by model type">
            {TYPES.map((t) => (
              <button
                key={t}
                type="button"
                className={typeFilter === t ? "active" : ""}
                aria-pressed={typeFilter === t}
                onClick={() => setTypeFilter(t)}
              >
                {t}
                {models ? <span className="type-count">{t === "All" ? models.length : counts.get(t) ?? 0}</span> : null}
              </button>
            ))}
          </div>
          {error ? <p className="error" role="alert">{error}</p> : null}
          {!models && !error ? <p className="empty">Loading model catalog…</p> : null}
          {models && filtered.length === 0 ? <p className="empty">No models match your filters.</p> : null}
          {filtered.length > 0 ? (
            <div className="table-scroll">
              <table className="models-table">
                <thead>
                  <tr><th>Model</th><th>Type</th><th className="num">Tokens used</th><th className="num">Requests</th><th aria-label="Actions" /></tr>
                </thead>
                <tbody>
                  {filtered.map((m) => {
                    const u = usage.get(m);
                    const type = modelType(m);
                    return (
                      <tr key={m} className="model-row" onClick={() => setSelected(m)}>
                        <td>
                          <button
                            type="button"
                            className="model-open"
                            onClick={(e) => { e.stopPropagation(); setSelected(m); }}
                            aria-label={`View info for ${displayName(m)}`}
                          >
                            <span className="model-name">{displayName(m)}</span>
                            <span className="model-id">{m}</span>
                          </button>
                        </td>
                        <td><span className="type-badge">{type}</span></td>
                        <td className="num">{u ? fmt(u.tokens) : "—"}</td>
                        <td className="num">{u ? fmt(u.requests) : "—"}</td>
                        <td className="num">
                          <button
                            type="button"
                            className="copy-btn"
                            onClick={async (e) => {
                              e.stopPropagation();
                              try {
                                await navigator.clipboard.writeText(m);
                                setCopied(m);
                              } catch {
                                setCopied(null);
                              }
                            }}
                          >
                            {copied === m ? "Copied" : "Copy ID"}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : null}
        </section>
      </div>

      {selected ? (
        <div className="modal-backdrop" onClick={() => setSelected(null)}>
          <div
            className="model-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="model-modal-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="model-modal-head">
              <div>
                <p className="page-eyebrow">Model info</p>
                <h2 id="model-modal-title">{displayName(selected)}</h2>
                <code className="model-modal-id">{selected}</code>
              </div>
              <button type="button" className="modal-close" onClick={() => setSelected(null)} aria-label="Close model info">×</button>
            </div>
            <div className="model-tags">
              <span className="type-badge">{modelType(selected)}</span>
              <span className="badge">Publisher: {publisher(selected)}</span>
            </div>
            <dl className="model-meta">
              <div><dt>Model ID</dt><dd><code>{selected}</code></dd></div>
              <div><dt>Publisher</dt><dd>{publisher(selected)}</dd></div>
              <div><dt>Type</dt><dd>{modelType(selected)}</dd></div>
              <div><dt>Availability</dt><dd>Via proxy catalog</dd></div>
            </dl>
            <h3 className="model-modal-subhead">Usage (all time)</h3>
            {selectedUsage ? (
              <div className="model-stats">
                <div><span>Total tokens</span><strong>{fmt(selectedUsage.tokens)}</strong></div>
                <div><span>Requests</span><strong>{fmt(selectedUsage.requests)}</strong></div>
                <div><span>Input tokens</span><strong>{fmt(selectedUsage.prompt_tokens ?? 0)}</strong></div>
                <div><span>Output tokens</span><strong>{fmt(selectedUsage.completion_tokens ?? 0)}</strong></div>
                <div><span>Thinking tokens</span><strong>{fmt(selectedUsage.reasoning_tokens ?? 0)}</strong></div>
                <div><span>Tool tokens</span><strong>{fmt(selectedUsage.tool_tokens ?? 0)}</strong></div>
                <div><span>Errors</span><strong>{fmt(selectedUsage.errors ?? 0)}</strong></div>
                <div><span>Avg TTFT</span><strong>{selectedUsage.avg_ttft_ms ? fmtMs(selectedUsage.avg_ttft_ms) : "—"}</strong></div>
                <div><span>Avg throughput</span><strong>{selectedUsage.avg_tps ? `${fmt1(selectedUsage.avg_tps)} tok/s` : "—"}</strong></div>
                <div><span>Last used</span><strong>{selectedUsage.last_ts ? new Date(selectedUsage.last_ts).toLocaleString() : "—"}</strong></div>
              </div>
            ) : (
              <p className="muted">No usage recorded yet for this model.</p>
            )}
            <div className="model-modal-actions">
              <button
                type="button"
                className="copy-btn"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(selected);
                    setCopied(selected);
                  } catch {
                    setCopied(null);
                  }
                }}
              >
                {copied === selected ? "Copied" : "Copy model ID"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </main>
  );
}
