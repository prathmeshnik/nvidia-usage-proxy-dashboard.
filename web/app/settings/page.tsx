"use client";

import { useCallback, useEffect, useState } from "react";
import {
  API_URL,
  clearNvidiaKey,
  createKey,
  deleteKey,
  fetchSettings,
  saveNvidiaKey,
  setKeyEnabled,
  type ApiKeyMeta,
  type KeyKind,
  type SettingsData,
} from "@/lib/api";
import Sidebar from "@/components/Sidebar";
import { useAuth } from "@/components/AuthProvider";

const fmt = (n: number) => new Intl.NumberFormat().format(Math.round(n));

function KeySecret({ value, prefix }: { value: string | null; prefix: string }) {
  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState(false);
  if (!value) {
    return (
      <span className="key-prefix" title="This key was created before keys were saved server-side. Delete and recreate it to make it viewable.">
        {prefix}… — recreate to view
      </span>
    );
  }
  return (
    <span className="key-secret">
      <code>{revealed ? value : `${prefix}…`}</code>
      <button type="button" className="copy-btn" onClick={() => setRevealed((v) => !v)}>
        {revealed ? "Hide" : "Reveal"}
      </button>
      <button
        type="button"
        className="copy-btn"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setCopied(true);
          } catch {
            setCopied(false);
          }
        }}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </span>
  );
}

function KeySection({
  kind,
  title,
  description,
  rows,
  token,
  reload,
  showUsage,
}: {
  kind: KeyKind;
  title: string;
  description: string;
  rows: ApiKeyMeta[];
  token: string;
  reload: () => Promise<void>;
  showUsage: boolean;
}) {
  const [label, setLabel] = useState("");
  const [created, setCreated] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Action failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel">
      <h2>{title}</h2>
      <p className="muted section-desc">{description}</p>

      {created ? (
        <div className="secret-once" role="alert">
          <p>
            <strong>New {kind} key created.</strong> You can reveal or copy it from the list below at any time.
          </p>
          <div className="secret-row">
            <code>{created}</code>
            <button
              type="button"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(created);
                  setCopied(true);
                } catch {
                  setCopied(false);
                }
              }}
            >
              {copied ? "Copied" : "Copy"}
            </button>
            <button type="button" onClick={() => { setCreated(null); setCopied(false); }}>Done</button>
          </div>
        </div>
      ) : null}

      <form
        className="create-row"
        onSubmit={(e) => {
          e.preventDefault();
          const name = label.trim();
          if (!name || busy) return;
          void act(async () => {
            setCreated(await createKey(token, kind, name));
            setLabel("");
          });
        }}
      >
        <label htmlFor={`new-${kind}`}>Name for the new {kind} key</label>
        <input
          id={`new-${kind}`}
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder={kind === "proxy" ? "e.g. opencode, laptop, script" : "e.g. phone, backup"}
          maxLength={40}
        />
        <button type="submit" disabled={busy || !label.trim()}>Create {kind} key</button>
      </form>
      {error ? <p className="error" role="alert">{error}</p> : null}

      {rows.length === 0 ? (
        <p className="empty">No {kind} keys yet.</p>
      ) : (
        <ul className="key-list">
          {rows.map((k) => (
            <li key={k.id} className="key-row">
              <span className="key-main">
                <span className="key-label">{k.label}</span>
                <span className={`badge ${k.enabled ? "badge-on" : "badge-off"}`}>{k.enabled ? "enabled" : "disabled"}</span>
                <KeySecret value={k.key} prefix={k.keyPrefix} />
              </span>
              <span className="key-meta">
                created {new Date(k.createdAt).toLocaleDateString()}
                {showUsage
                  ? ` · ${fmt(k.requests)} requests · ${fmt(k.tokens)} tokens${k.lastUsedAt ? ` · last used ${new Date(k.lastUsedAt).toLocaleString()}` : " · never used"}`
                  : ""}
              </span>
              <span className="key-actions">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void act(() => setKeyEnabled(token, k.id, !k.enabled))}
                >
                  {k.enabled ? "Disable" : "Enable"}
                </button>
                <button
                  type="button"
                  className="danger"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(`Delete the ${kind} key "${k.label}"? Clients using it will be rejected immediately.`)) {
                      void act(() => deleteKey(token, k.id));
                    }
                  }}
                >
                  Delete
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export default function SettingsPage() {
  const { token, user, signOut } = useAuth();
  const [data, setData] = useState<SettingsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [endpointCopied, setEndpointCopied] = useState(false);
  const [nvidiaInput, setNvidiaInput] = useState("");
  const [nvidiaBusy, setNvidiaBusy] = useState(false);
  const [nvidiaError, setNvidiaError] = useState<string | null>(null);
  const [nvidiaNotice, setNvidiaNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!token) return;
    try {
      setData(await fetchSettings(token));
      setError(null);
    } catch (e) {
      if (e instanceof Error && e.message === "unauthorized") {
        void signOut();
      } else {
        setError(e instanceof Error ? e.message : "Failed to load settings.");
      }
    }
  }, [token, signOut]);

  useEffect(() => { void load(); }, [load]);

  async function updateNvidiaKey(action: "save" | "clear") {
    if (!token) return;
    setNvidiaBusy(true);
    setNvidiaError(null);
    setNvidiaNotice(null);
    try {
      if (action === "save") {
        await saveNvidiaKey(token, nvidiaInput.trim());
        setNvidiaInput("");
        setNvidiaNotice("NVIDIA API key saved. New requests use it immediately.");
      } else {
        await clearNvidiaKey(token);
        setNvidiaNotice("Saved key removed.");
      }
      await load();
    } catch (e) {
      setNvidiaError(e instanceof Error ? e.message : "Failed to update NVIDIA API key.");
    } finally {
      setNvidiaBusy(false);
    }
  }

  const proxyKeys = (data?.keys ?? []).filter((k) => k.kind === "proxy");
  const activeProxy = proxyKeys.filter((k) => k.enabled).length;
  const endpoint = `${API_URL}/v1`;
  const nvidiaSource = data?.env.nvidiaKeySource ?? (data?.env.nvidiaKeyConfigured ? "env" : "none");

  return (
    <main className="wrap">
      <Sidebar />
      <div className="main-col">
      <header className="page-head">
        <div>
          <h1 className="page-title">Settings</h1>
          <p className="muted page-sub"><span className="live-dot" aria-hidden="true" />Manage proxy keys and the upstream NVIDIA connection.</p>
        </div>
      </header>

      {error ? <p className="error banner" role="alert">{error} <button onClick={() => void load()}>Retry</button></p> : null}
      {!data && !error ? <p className="muted" style={{ marginTop: 16 }}>Loading settings…</p> : null}

      {data ? (
        <>
          <section className="settings-stats" aria-label="Access summary">
            <div className="setting-stat">
              <span className="setting-stat-label">Proxy API keys</span>
              <strong>{activeProxy} <small>of {proxyKeys.length} active</small></strong>
              <span className="setting-stat-sub">Used by clients to authenticate to the proxy</span>
            </div>
            <div className="setting-stat">
              <span className="setting-stat-label">Signed in as</span>
              <strong>{user.email}</strong>
              <span className="setting-stat-sub">Firebase account · personal workspace</span>
            </div>
            <div className="setting-stat">
              <span className="setting-stat-label">Upstream NVIDIA key</span>
              <strong className={data.env.nvidiaKeyConfigured ? "ok" : "bad"}>{data.env.nvidiaKeyConfigured ? "Configured" : "Missing"}</strong>
              <span className="setting-stat-sub">
                {nvidiaSource === "dashboard"
                  ? "Saved from the dashboard (stored in D1)"
                  : nvidiaSource === "env"
                    ? "Stored as the NVIDIA_API_KEY Worker secret"
                    : "Not configured"}
              </span>
            </div>
          </section>

          <div className="settings-grid">
            <div className="settings-main">
              <KeySection
                kind="proxy"
                title="Proxy API keys"
                description="Clients (OpenCode, scripts) authenticate to the proxy with these instead of your NVIDIA key. Usage below is aggregated from the request log."
                rows={proxyKeys}
                token={token}
                reload={load}
                showUsage
              />
              {data.env.proxyKeyLabels.length > 0 ? (
                <p className="muted env-note">
                  Also active from the <code>PROXY_API_KEY</code> secret: {data.env.proxyKeyLabels.join(", ")}. These are managed with{" "}
                  <code>wrangler secret put</code>, not here.
                </p>
              ) : null}
            </div>

            <aside className="settings-side">
              <section className="panel">
                <h2>Proxy endpoint</h2>
                <p className="muted section-desc">Point OpenAI-compatible clients here and use a proxy key as the Bearer token.</p>
                <div className="endpoint-box">
                  <code>{endpoint}</code>
                  <button
                    type="button"
                    className="copy-btn"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(endpoint);
                        setEndpointCopied(true);
                        setTimeout(() => setEndpointCopied(false), 1600);
                      } catch { /* clipboard unavailable */ }
                    }}
                  >
                    {endpointCopied ? "Copied" : "Copy"}
                  </button>
                </div>
                <p className="muted">Keys created here are active immediately. Disable or delete one to revoke access.</p>
              </section>

              <section className="panel">
                <h2>Upstream NVIDIA key</h2>
                <p className="muted section-desc">
                  {nvidiaSource === "dashboard"
                    ? "Configured from this dashboard. The value is stored server-side and never sent back to the browser."
                    : nvidiaSource === "env"
                      ? "Configured as the NVIDIA_API_KEY Worker secret. A key saved here takes precedence over it."
                      : "Not configured. Paste your NVIDIA API key below to start proxying requests."}{" "}
                  Rotate it any time; old clients keep working because they only hold proxy keys.
                </p>
                <form
                  className="create-row nvidia-key-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!nvidiaInput.trim() || nvidiaBusy) return;
                    void updateNvidiaKey("save");
                  }}
                >
                  <label htmlFor="nvidia-key">{nvidiaSource === "dashboard" ? "Replace saved key" : "Add NVIDIA API key"}</label>
                  <input
                    id="nvidia-key"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={nvidiaInput}
                    onChange={(e) => setNvidiaInput(e.target.value)}
                    placeholder="nvapi-..."
                    maxLength={512}
                    disabled={nvidiaBusy}
                  />
                  <button type="submit" disabled={nvidiaBusy || !nvidiaInput.trim()}>
                    {nvidiaBusy ? "Saving…" : "Save key"}
                  </button>
                </form>
                {nvidiaSource === "dashboard" ? (
                  <button
                    type="button"
                    className="copy-btn"
                    disabled={nvidiaBusy}
                    onClick={() => {
                      if (window.confirm("Remove the saved NVIDIA API key? The proxy will fall back to the Worker secret, if configured.")) {
                        void updateNvidiaKey("clear");
                      }
                    }}
                  >
                    Remove saved key
                  </button>
                ) : null}
                {nvidiaError ? <p className="error" role="alert">{nvidiaError}</p> : null}
                {nvidiaNotice ? <p className="muted" role="status">{nvidiaNotice}</p> : null}
                <p className="muted">Fallback with the Worker secret:</p>
                <pre className="cmd-box">cd worker
npx wrangler secret put NVIDIA_API_KEY</pre>
              </section>
            </aside>
          </div>
        </>
      ) : null}
      </div>
    </main>
  );
}
