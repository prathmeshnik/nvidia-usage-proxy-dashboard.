"use client";

import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { API_URL, fetchDashboard, type DashboardData } from "@/lib/api";
import Sidebar from "@/components/Sidebar";
import { useAuth } from "@/components/AuthProvider";

const TOP_RANGES = [
  { key: "24h", label: "Today" },
  { key: "7d", label: "7 days" },
  { key: "30d", label: "30 days" },
  { key: "all", label: "All time" },
] as const;

const RANGE_OPTIONS = [
  { key: "15m", label: "15 minutes" },
  { key: "30m", label: "30 minutes" },
  { key: "45m", label: "45 minutes" },
  { key: "1h", label: "1 hour" },
  { key: "2h", label: "2 hours" },
  { key: "3h", label: "3 hours" },
  { key: "6h", label: "6 hours" },
  { key: "12h", label: "12 hours" },
  { key: "24h", label: "24 hours" },
  { key: "7d", label: "7 days" },
  { key: "30d", label: "30 days" },
  { key: "90d", label: "90 days" },
  { key: "all", label: "All time" },
  { key: "custom", label: "Custom" },
] as const;

type RangeKey = (typeof RANGE_OPTIONS)[number]["key"];

const RANGE_LABEL: Record<string, string> = {
  "15m": "Last 15 minutes",
  "30m": "Last 30 minutes",
  "45m": "Last 45 minutes",
  "1h": "Last hour",
  "2h": "Last 2 hours",
  "3h": "Last 3 hours",
  "6h": "Last 6 hours",
  "12h": "Last 12 hours",
  "24h": "Last 24 hours",
  "7d": "Last 7 days",
  "30d": "Last 30 days",
  "90d": "Last 90 days",
  all: "All time",
};

const fmt = (n: number) => new Intl.NumberFormat().format(Math.round(n));
const fmt1 = (n: number) => n.toFixed(1);
const fmtMs = (n: number) => (n >= 1000 ? `${fmt1(n / 1000)}s` : `${Math.round(n)}ms`);
const fmtStamp = (ts: number) =>
  new Date(ts).toLocaleString("en-US", {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
const dash = (n: number | null) => (n === null ? "—" : fmt(n));

function toLocalInput(ms: number): string {
  const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000);
  return d.toISOString().slice(0, 16);
}

function fromLocalInput(value: string): number | null {
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function bucketNote(bucketMs?: number): string {
  if (!bucketMs) return "";
  if (bucketMs < 60_000) return `${Math.round(bucketMs / 1000)}-second buckets`;
  if (bucketMs < 3_600_000) return `${Math.round(bucketMs / 60_000)}-minute buckets`;
  if (bucketMs < 86_400_000) return `${Math.round(bucketMs / 3_600_000)}-hour buckets`;
  return `${Math.round(bucketMs / 86_400_000)}-day buckets`;
}

/** Eases a changing number toward its target so live counters glide instead of jumping. */
function AnimatedNumber({ value, format = fmt }: { value: number; format?: (n: number) => string }) {
  const [display, setDisplay] = useState(value);
  const currentRef = useRef(value);
  useEffect(() => {
    const from = currentRef.current;
    const delta = value - from;
    if (Math.abs(delta) < 0.001) {
      currentRef.current = value;
      setDisplay(value);
      return;
    }
    const start = performance.now();
    const duration = 420;
    let raf = 0;
    const tick = (t: number) => {
      const p = Math.min(1, (t - start) / duration);
      const eased = 1 - Math.pow(1 - p, 3);
      const next = from + delta * eased;
      currentRef.current = next;
      setDisplay(next);
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value]);
  return <>{format(display)}</>;
}

function Stat({ label, value, sub, foot }: { label: string; value: string; sub?: string; foot?: ReactNode }) {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {sub ? <div className="stat-sub">{sub}</div> : null}
      {foot ?? null}
    </div>
  );
}

function Onboarding() {
  return (
    <section className="panel onboard">
      <h2>No requests logged yet</h2>
      <p className="muted">
        This dashboard only records requests that pass through your proxy. Calls made directly to NVIDIA with your{" "}
        <code>nvapi-…</code> key bypass it and stay invisible here.
      </p>
      <ol className="steps">
        <li>Point any OpenAI-compatible client at the proxy base URL below.</li>
        <li>Authenticate with your <code>sk-proxy-…</code> key instead of the NVIDIA key. The Worker swaps in the real key server-side.</li>
        <li>Requests appear here automatically (refreshes every 5 seconds).</li>
      </ol>
      <div className="code-grid">
        <div>
          <div className="code-title">curl</div>
          <pre>{`curl ${API_URL}/v1/chat/completions \\
  -H "Authorization: Bearer sk-proxy-…" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"<model-id>","messages":[{"role":"user","content":"Say hi"}]}'`}</pre>
        </div>
        <div>
          <div className="code-title">OpenCode (opencode.json)</div>
          <pre>{`{
  "providers": {
    "nvidia-proxy": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "${API_URL}/v1",
        "apiKey": "{env:NVIDIA_PROXY_KEY}"
      },
      "discovery": { "format": "openai" }
    }
  }
}`}</pre>
        </div>
      </div>
    </section>
  );
}

function Breakdown({ title, rows, getName }: { title: string; rows: { name: string; requests: number; tokens: number }[]; getName: (r: (typeof rows)[number]) => string }) {
  const max = Math.max(1, ...rows.map((r) => r.tokens));
  return (
    <section className="panel">
      <h2>{title}</h2>
      {rows.length === 0 ? (
        <p className="empty">No requests in this range yet.</p>
      ) : (
        <ul className="breakdown">
          {rows.map((r, i) => (
            <li key={`${getName(r)}-${i}`}>
              <span className="bd-name" title={getName(r)}>{getName(r)}</span>
              <span className="bd-bar"><span style={{ width: `${(r.tokens / max) * 100}%` }} /></span>
              <span className="bd-num">{fmt(r.tokens)} tok</span>
              <span className="bd-req">{fmt(r.requests)} req</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const fmtCompact = (n: number) =>
  new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(n);

interface Pt { x: number; y: number }

/** Catmull-Rom → cubic Bézier smoothing, control points clamped to the plot
 *  area so the curve can never overshoot above the top or below the baseline. */
function smoothPath(pts: Pt[], minY: number, maxY: number): string {
  if (pts.length < 2) return pts.length ? `M${pts[0].x},${pts[0].y}` : "";
  const clampY = (v: number) => Math.min(maxY, Math.max(minY, v));
  let d = `M${pts[0].x},${pts[0].y}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[Math.min(pts.length - 1, i + 2)];
    const c1x = p1.x + (p2.x - p0.x) / 6, c1y = clampY(p1.y + (p2.y - p0.y) / 6);
    const c2x = p2.x - (p3.x - p1.x) / 6, c2y = clampY(p2.y - (p3.y - p1.y) / 6);
    d += `C${c1x.toFixed(1)},${c1y.toFixed(1)} ${c2x.toFixed(1)},${c2y.toFixed(1)} ${p2.x.toFixed(1)},${p2.y.toFixed(1)}`;
  }
  return d;
}

/** Formats a bucket timestamp in the viewer's browser timezone. */
function chartLabel(ts: number, bucketMs: number, tooltip = false): string {
  const opts: Intl.DateTimeFormatOptions = bucketMs >= 86_400_000
    ? { month: "short", day: "numeric" }
    : { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  if (tooltip && bucketMs < 60_000) opts.second = "2-digit";
  return new Date(ts).toLocaleString("en-US", opts);
}

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const exp = 10 ** Math.floor(Math.log10(v));
  const f = v / exp;
  const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
  return nice * exp;
}

function TokenChart({ series, mode, bucketMs }: { series: DashboardData["timeseries"]; mode: "cumulative" | "buckets"; bucketMs: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 780, H = 300, padL = 56, padR = 20, padT = 16, padB = 36;
  const iw = W - padL - padR, ih = H - padT - padB;
  const baseline = padT + ih;
  const n = series.length;
  const cumulativeMode = mode === "cumulative";
  const cumulative: number[] = [];
  series.reduce((acc, d) => {
    const v = acc + (d.tokens ?? (d.in_tokens ?? 0) + (d.out_tokens ?? 0));
    cumulative.push(v);
    return v;
  }, 0);
  const rawMax = cumulativeMode
    ? cumulative[n - 1] ?? 0
    : Math.max(0, ...series.flatMap((d) => [d.in_tokens ?? 0, d.out_tokens ?? 0]));
  const max = niceMax(rawMax);
  const y = (v: number) => padT + ih - (v / max) * ih;
  const slot = iw / Math.max(1, n);
  const xLine = (i: number) => padL + (n <= 1 ? iw / 2 : (i / (n - 1)) * iw);
  const xSlot = (i: number) => padL + (i + 0.5) * slot;
  const cumPts: Pt[] = series.map((_, i) => ({ x: xLine(i), y: y(cumulative[i]) }));
  const area = cumulativeMode && cumPts.length > 1
    ? `${smoothPath(cumPts, padT, baseline)}L${cumPts[cumPts.length - 1].x},${baseline}L${cumPts[0].x},${baseline}Z`
    : null;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => t * max);
  const labelIdx = new Set<number>();
  const labelCount = Math.min(6, n);
  for (let k = 0; k < labelCount; k++) {
    labelIdx.add(labelCount === 1 ? 0 : Math.round((k * (n - 1)) / (labelCount - 1)));
  }
  const barW = Math.max(2, Math.min(10, slot * 0.28));
  const groupGap = 2;
  const active = hover !== null && hover < n ? hover : null;
  const hoverD = active !== null ? series[active] : null;
  const hoverIn = hoverD ? hoverD.in_tokens ?? 0 : 0;
  const hoverOut = hoverD ? hoverD.out_tokens ?? 0 : 0;
  const hoverTotal = hoverD ? hoverD.tokens ?? hoverIn + hoverOut : 0;
  const hoverX = active === null ? 0 : cumulativeMode ? xLine(active) : xSlot(active);
  const hoverY = active === null ? 0 : y(cumulativeMode ? cumulative[active] : Math.max(hoverIn, hoverOut));
  const tipLeft = Math.min(86, Math.max(14, (hoverX / W) * 100));
  const tipTop = Math.max(26, Math.min(82, (hoverY / H) * 100));

  return (
    <div className="chart-wrap">
    <svg className="chart-svg" viewBox={`0 0 ${W} ${H}`} role="img"
      aria-label={`Token usage over time: ${series.map((d) => `${chartLabel(d.ts, bucketMs)} ${fmt(d.in_tokens ?? 0)} in, ${fmt(d.out_tokens ?? 0)} out`).join("; ")}`}>
      <defs>
        <linearGradient id="cumFill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--area-stop)" stopOpacity="0.22" />
          <stop offset="100%" stopColor="var(--area-stop)" stopOpacity="0" />
        </linearGradient>
        <linearGradient id="barIn" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--bar-start)" />
          <stop offset="100%" stopColor="var(--bar-end)" />
        </linearGradient>
      </defs>
      {ticks.map((t) => (
        <g key={t}>
          <line x1={padL} x2={W - padR} y1={y(t)} y2={y(t)} className="grid-line" />
          <text x={padL - 10} y={y(t) + 4} textAnchor="end" className="axis-label">{t === 0 ? "0" : fmtCompact(t)}</text>
        </g>
      ))}
      {cumulativeMode ? (
        <>
          {area ? <path d={area} className="area-cum" /> : null}
          {n > 1 ? <path d={smoothPath(cumPts, padT, baseline)} className="line-cum" /> : null}
          {active !== null ? (
            <>
              <circle cx={hoverX} cy={y(cumulative[active])} r={7} className="dot-cum-halo" />
              <circle cx={hoverX} cy={y(cumulative[active])} r={4} className="dot-cum" />
            </>
          ) : n > 0 && cumulative[n - 1] > 0 ? (
            <>
              <circle cx={xLine(n - 1)} cy={y(cumulative[n - 1])} r={8} className="dot-cum-halo" />
              <circle cx={xLine(n - 1)} cy={y(cumulative[n - 1])} r={4} className="dot-cum" />
            </>
          ) : null}
        </>
      ) : null}
      {series.map((d, i) => {
        const inV = d.in_tokens ?? 0;
        const outV = d.out_tokens ?? 0;
        const showLabel = labelIdx.has(i);
        if (cumulativeMode) {
          return (
            <g key={`${d.ts}-${i}`} className={`chart-slot${active === i ? " active" : ""}`}>
              <rect
                x={padL + i * slot} y={padT} width={slot} height={ih} className="chart-hit"
                onPointerEnter={() => setHover(i)}
                onPointerMove={() => setHover(i)}
                onPointerLeave={() => setHover((h) => (h === i ? null : h))}
              />
              {showLabel ? (
                <text
                  x={xLine(i)}
                  y={H - 10}
                  textAnchor={i === 0 ? "start" : i === n - 1 ? "end" : "middle"}
                  className="axis-label"
                >
                  {chartLabel(d.ts, bucketMs)}
                </text>
              ) : null}
            </g>
          );
        }
        const center = xSlot(i);
        const inH = inV > 0 ? Math.max(2, baseline - y(inV)) : 0;
        const outH = outV > 0 ? Math.max(2, baseline - y(outV)) : 0;
        const groupW = barW * 2 + groupGap;
        const inX = center - groupW / 2;
        const outX = inX + barW + groupGap;
        return (
          <g key={`${d.ts}-${i}`} className={`chart-slot${active === i ? " active" : ""}`}>
            <rect
              x={padL + i * slot} y={padT} width={slot} height={ih} className="chart-hit"
              onPointerEnter={() => setHover(i)}
              onPointerMove={() => setHover(i)}
              onPointerLeave={() => setHover((h) => (h === i ? null : h))}
            />
            {inH > 0 ? (
              <rect x={inX} y={baseline - inH} width={barW} height={inH} rx={Math.min(2, barW / 2)} className="bar-in" />
            ) : null}
            {outH > 0 ? (
              <rect x={outX} y={baseline - outH} width={barW} height={outH} rx={Math.min(2, barW / 2)} className="bar-out" />
            ) : null}
            {showLabel ? (
              <text
                x={center}
                y={H - 10}
                textAnchor={i === 0 ? "start" : i === n - 1 ? "end" : "middle"}
                className="axis-label"
              >
                {chartLabel(d.ts, bucketMs)}
              </text>
            ) : null}
          </g>
        );
      })}
      {active !== null && hoverD ? (
        <line x1={hoverX} x2={hoverX} y1={padT} y2={baseline} className="hover-guide" />
      ) : null}
    </svg>
    {active !== null && hoverD ? (
      <div className="chart-tip" style={{ left: `${tipLeft}%`, top: `${tipTop}%` }} role="status">
        <div className="chart-tip-label">{chartLabel(hoverD.ts, bucketMs, true)}</div>
        <div className="chart-tip-row"><span>Tokens</span><strong>{fmt(hoverTotal)}</strong></div>
        <div className="chart-tip-row"><span>Input</span><strong>{fmt(hoverIn)}</strong></div>
        <div className="chart-tip-row"><span>Output</span><strong>{fmt(hoverOut)}</strong></div>
        {cumulativeMode ? (
          <div className="chart-tip-row"><span>Cumulative</span><strong>{fmt(cumulative[active])}</strong></div>
        ) : null}
        <div className="chart-tip-row"><span>Requests</span><strong>{fmt(hoverD.requests)}</strong></div>
      </div>
    ) : null}
    </div>
  );
}

const SHARE_COLORS = ["var(--share-1)", "var(--share-2)", "var(--share-3)", "var(--share-4)", "var(--share-5)", "var(--share-6)", "var(--share-7)", "var(--share-8)"];

function ModelShare({ rows }: { rows: DashboardData["byModel"] }) {
  const total = rows.reduce((a, r) => a + r.tokens, 0);
  if (total === 0) return <p className="empty">No requests in this range yet.</p>;
  return (
    <ul className="share-list">
      {rows.map((r, i) => {
        const pct = (r.tokens / total) * 100;
        return (
          <li key={r.model} className="share-row">
            <span className="legend-dot" style={{ background: SHARE_COLORS[i % SHARE_COLORS.length] }} />
            <span className="share-name" title={r.model}>{r.model}</span>
            <span className="share-bar" aria-hidden="true">
              <span style={{ width: `${pct}%`, background: SHARE_COLORS[i % SHARE_COLORS.length] }} />
            </span>
            <span className="share-pct num">{fmt1(pct)}%</span>
            <span className="share-tok num">{fmtCompact(r.tokens)}</span>
          </li>
        );
      })}
    </ul>
  );
}

interface LiveItem {
  id: string;
  sessionId?: string | null;
  ts: number;
  model: string | null;
  keyLabel: string;
  path: string;
  stream: boolean;
  state: "running" | "done";
  ttftMs: number | null;
  chunks: number;
  chars: number;
  status?: number;
  promptTokens?: number | null;
  estPromptTokens?: number | null;
  completionTokens?: number | null;
  totalTokens?: number | null;
  latencyMs?: number;
  genMs?: number | null;
  errorDetail?: string | null;
  requestBytes?: number | null;
  responseBytes?: number | null;
  estOutTokens?: number | null;
  estRateRecent?: number | null;
  estThinkingTokens?: number | null;
  estTextTokens?: number | null;
  estToolTokens?: number | null;
  estThinkingRate?: number | null;
  estTextRate?: number | null;
  estToolRate?: number | null;
  reasoningTokens?: number | null;
  textTokens?: number | null;
  toolTokens?: number | null;
  splitEstimated?: number;
}

interface SpeedHistoryPoint { t: number; v: number; tool?: number }
interface ToolUsePoint { t: number; name: string }

function LiveSpeedChart({ history, toolUses }: { history: SpeedHistoryPoint[]; toolUses: ToolUsePoint[] }) {
  const W = 760, H = 132, padL = 44, padR = 12, padT = 18, padB = 22;
  const iw = W - padL - padR, ih = H - padT - padB, baseline = padT + ih;
  const now = Date.now();
  const start = now - 60_000;
  const points = history.filter((p) => p.t >= start);
  const latest = points[points.length - 1]?.v ?? 0;
  const max = niceMax(Math.max(1, ...points.map((p) => p.v)));
  const x = (t: number) => padL + Math.max(0, Math.min(1, (t - start) / 60_000)) * iw;
  const y = (v: number) => padT + ih - (v / max) * ih;
  const pts: Pt[] = points.map((p) => ({ x: x(p.t), y: y(p.v) }));
  const line = pts.length > 1 ? smoothPath(pts, padT, baseline) : "";
  const area = pts.length > 1
    ? `${line}L${pts[pts.length - 1].x},${baseline}L${pts[0].x},${baseline}Z`
    : null;
  const toolPts: Pt[] = points.map((p) => ({ x: x(p.t), y: y(Math.min(p.tool ?? 0, p.v)) }));
  const toolLine = toolPts.length > 1 ? smoothPath(toolPts, padT, baseline) : "";
  const toolArea = toolPts.length > 1
    ? `${toolLine}L${toolPts[toolPts.length - 1].x},${baseline}L${toolPts[0].x},${baseline}Z`
    : null;
  const visibleToolUses = toolUses.filter((u) => u.t >= start);
  const ticks = [0, max / 2, max];
  return (
    <div className="speed-chart">
      <div className="speed-head">
        <span>Token speed · last 60s{visibleToolUses.length > 0 ? <span className="speed-tool-legend"><i aria-hidden="true" /> tool use</span> : null}</span>
        <strong className="num"><AnimatedNumber value={latest} format={(n) => `${fmt1(n)} tok/s`} /></strong>
      </div>
      <svg
        className="chart-svg speed-svg"
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`Live token speed over the last 60 seconds, currently ${fmt1(latest)} tokens per second`}
      >
        {ticks.map((t) => (
          <g key={t}>
            <line x1={padL} x2={W - padR} y1={y(t)} y2={y(t)} className="grid-line" />
            <text x={padL - 8} y={y(t) + 4} textAnchor="end" className="axis-label">
              {t === 0 ? "0" : fmt1(t)}
            </text>
          </g>
        ))}
        {area ? <path d={area} className="area-speed" /> : null}
        {line ? <path d={line} className="line-speed" /> : null}
        {toolArea ? <path d={toolArea} className="area-tool" /> : null}
        {toolLine ? <path d={toolLine} className="line-tool" /> : null}
        {visibleToolUses.map((u, i) => (
          <g key={`${u.t}-${u.name}-${i}`} className="tool-use">
            <line x1={x(u.t)} x2={x(u.t)} y1={padT} y2={baseline} className="tool-marker" />
            <circle cx={x(u.t)} cy={padT} r={2.2} className="tool-dot" />
            <text x={x(u.t)} y={padT - 5} textAnchor="middle" className="tool-label">
              {u.name.length > 14 ? `${u.name.slice(0, 13)}…` : u.name}
            </text>
          </g>
        ))}
        {pts.length > 0 ? <circle cx={pts[pts.length - 1].x} cy={pts[pts.length - 1].y} r={3.5} className="dot-speed" /> : null}
        <text x={padL} y={H - 6} className="axis-label">-60s</text>
        <text x={W - padR} y={H - 6} textAnchor="end" className="axis-label">now</text>
      </svg>
    </div>
  );
}

function LivePanel({ items, status, now, history, toolUses }: { items: LiveItem[]; status: string; now: number; history: SpeedHistoryPoint[]; toolUses: ToolUsePoint[] }) {
  const runningItems = items.filter((i) => i.state === "running");
  const ordered = [...items].sort((a, b) => {
    const rank = (i: LiveItem) => (i.state === "running" ? 0 : 1);
    return rank(a) - rank(b) || b.ts - a.ts;
  });
  const running = runningItems.length;
  const sumRunning = (fn: (i: LiveItem) => number) => runningItems.reduce((n, i) => n + fn(i), 0);
  const liveInput = sumRunning((i) => i.promptTokens ?? i.estPromptTokens ?? 0);
  const liveInputEstimated = runningItems.some((i) => i.promptTokens == null);
  const liveThink = sumRunning((i) => i.estThinkingTokens ?? 0);
  const liveText = sumRunning((i) => i.estTextTokens ?? 0);
  const liveTool = sumRunning((i) => i.estToolTokens ?? 0);
  const liveThinkRate = sumRunning((i) => i.estThinkingRate ?? 0);
  const liveTextRate = sumRunning((i) => i.estTextRate ?? 0);
  const liveToolRate = sumRunning((i) => i.estToolRate ?? 0);
  const liveTotalRate = sumRunning((i) => i.estRateRecent ?? 0);
  const mixTotal = liveThink + liveText + liveTool;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  const showSpeedChart = running > 0 || items.length > 0;
  return (
    <section className="panel live-panel" aria-label="Live activity">
      <div className="chart-head">
        <h2>
          Live activity{" "}
          <span className="muted live-status">
            <span className={`live-dot${status === "live" ? "" : " dot-off"}`} aria-hidden="true" />
            {status === "live" ? "connected" : status === "connecting" ? "connecting…" : "reconnecting…"}
            {running > 0 ? ` · ${running} in flight` : ""}
          </span>
        </h2>
        <span className="muted">running and recently finished requests</span>
      </div>
      {running > 0 ? (
        <>
          <div className="live-metrics live-totals" aria-label="Live totals across in-flight requests">
            <div className="live-metric">
              <span>Input{running > 1 ? " (all)" : ""}</span>
              <strong>{liveInputEstimated ? "~" : ""}<AnimatedNumber value={liveInput} /></strong>
            </div>
            <div className="live-metric">
              <span>
                <i className="mix-dot mix-think" aria-hidden="true" />Thinking ·{" "}
                <AnimatedNumber value={liveThinkRate} format={fmt1} /> tok/s
              </span>
              <strong><AnimatedNumber value={liveThink} /></strong>
            </div>
            <div className="live-metric">
              <span>
                <i className="mix-dot mix-text" aria-hidden="true" />Output ·{" "}
                <AnimatedNumber value={liveTextRate} format={fmt1} /> tok/s
              </span>
              <strong><AnimatedNumber value={liveText} /></strong>
            </div>
            <div className="live-metric">
              <span>
                <i className="mix-dot mix-tool" aria-hidden="true" />Tools ·{" "}
                <AnimatedNumber value={liveToolRate} format={fmt1} /> tok/s
              </span>
              <strong><AnimatedNumber value={liveTool} /></strong>
            </div>
            {mixTotal > 0 ? (
              <div
                className="mix-bar"
                role="img"
                aria-label={`Generated tokens: ${fmt(liveThink)} thinking, ${fmt(liveText)} output, ${fmt(liveTool)} tools`}
              >
                <span className="mix-think" style={{ width: `${(liveThink / mixTotal) * 100}%` }} />
                <span className="mix-text" style={{ width: `${(liveText / mixTotal) * 100}%` }} />
                <span className="mix-tool" style={{ width: `${(liveTool / mixTotal) * 100}%` }} />
              </div>
            ) : null}
          </div>
          <p className="muted live-submeta">
            {running} in flight · <AnimatedNumber value={liveTotalRate} format={fmt1} /> tok/s total · estimates from streamed text, exact counts on completion
          </p>
        </>
      ) : null}
      {showSpeedChart ? <LiveSpeedChart history={history} toolUses={toolUses} /> : null}
      {ordered.length === 0 ? (
        <p className="empty">No requests in flight. Active and recently finished requests will appear here.</p>
      ) : (
        <>
          <ul className="live-list">
            {ordered.map((i) => {
              const estOut = i.estOutTokens ?? i.chars / 4;
              const genElapsedMs = i.ttftMs !== null ? now - i.ts - i.ttftMs : 0;
              const estRate = genElapsedMs > 500 && estOut > 0 ? (estOut * 1000) / genElapsedMs : 0;
              const recentRate = i.estRateRecent ?? estRate;
              const splitMark = i.splitEstimated ? "~" : "";
              const splitNum = (n: number | null | undefined) =>
                n == null ? "—" : `${splitMark}${fmt(n)}`;
              const bytesLabel = i.requestBytes != null || i.responseBytes != null
                ? ` · ↓${fmtCompact(i.responseBytes ?? 0)}B received · ↑${fmtCompact(i.requestBytes ?? 0)}B sent`
                : "";
              const approx = (n: number | null | undefined, format = fmt) =>
                n != null && n >= 1 ? <><span>~</span><AnimatedNumber value={n} format={format} /></> : <>—</>;
              const tokPerSec = i.completionTokens != null && i.genMs
                ? (i.completionTokens * 1000) / i.genMs
                : null;
              return (
                <Fragment key={i.id}>
                <li className={i.state === "running" ? "live-row live-running" : "live-row live-done"}>
                  <span className={i.state === "running" ? "pulse-dot" : "done-dot"} aria-hidden="true" />
                  <span className="live-model" title={i.model ?? i.path}>{i.model ?? (i.path || "—")}</span>
                  <span className="badge">{i.keyLabel}</span>
                  {i.stream ? <span className="badge">stream</span> : null}
                  {i.state === "running" ? (
                    <>
                      <div className="live-metrics">
                        <div className="live-metric">
                          <span>Input</span>
                          <strong>
                            {i.promptTokens != null ? <AnimatedNumber value={i.promptTokens} />
                              : i.estPromptTokens != null ? <>~<AnimatedNumber value={i.estPromptTokens} format={(n) => fmtCompact(n)} /></>
                              : "—"}
                          </strong>
                        </div>
                        <div className="live-metric">
                          <span>Thinking</span>
                          <strong>{approx(i.estThinkingTokens)}</strong>
                        </div>
                        <div className="live-metric">
                          <span>Output</span>
                          <strong>{approx(i.estTextTokens ?? (i.estThinkingTokens == null ? estOut : null))}</strong>
                        </div>
                        <div className="live-metric">
                          <span>Tools</span>
                          <strong>{approx(i.estToolTokens)}</strong>
                        </div>
                        <div className="live-metric">
                          <span>Current speed</span>
                          <strong>
                            {recentRate > 0 ? <>~<AnimatedNumber value={recentRate} format={fmt1} /> tok/s</> : "—"}
                          </strong>
                        </div>
                        <div className="live-metric">
                          <span>Average speed</span>
                          <strong>
                            {estRate > 0 ? <>~<AnimatedNumber value={estRate} format={fmt1} /> tok/s</> : "—"}
                          </strong>
                        </div>
                      </div>
                      <span className="live-meta num live-submeta">
                        {fmt1((now - i.ts) / 1000)}s elapsed
                        {i.ttftMs !== null ? ` · first token ${fmtMs(i.ttftMs)}` : " · waiting for first token"}
                        {i.chunks > 0 ? ` · ${fmt(i.chunks)} chunks` : ""}
                        {bytesLabel}
                      </span>
                    </>
                  ) : (
                    <>
                      <div className="live-metrics">
                        <div className="live-metric">
                          <span>Input</span>
                          <strong>{i.promptTokens == null ? "—" : `${i.splitEstimated ? "~" : ""}${fmt(i.promptTokens)}`}</strong>
                        </div>
                        <div className="live-metric">
                          <span>Thinking</span>
                          <strong>{splitNum(i.reasoningTokens)}</strong>
                        </div>
                        <div className="live-metric">
                          <span>Text</span>
                          <strong>{splitNum(i.textTokens)}</strong>
                        </div>
                        <div className="live-metric">
                          <span>Tools</span>
                          <strong>{splitNum(i.toolTokens)}</strong>
                        </div>
                        <div className="live-metric">
                          <span>Output</span>
                          <strong>{i.completionTokens == null ? "—" : `${i.splitEstimated ? "~" : ""}${fmt(i.completionTokens)}`}</strong>
                        </div>
                        <div className="live-metric">
                          <span>Total</span>
                          <strong>{i.totalTokens == null ? "—" : `${i.splitEstimated ? "~" : ""}${fmt(i.totalTokens)}`}</strong>
                        </div>
                        <div className="live-metric">
                          <span>TTFT</span>
                          <strong>{i.ttftMs == null ? "—" : fmtMs(i.ttftMs)}</strong>
                        </div>
                        <div className="live-metric">
                          <span>Tok/s</span>
                          <strong>{tokPerSec == null ? "—" : fmt1(tokPerSec)}</strong>
                        </div>
                      </div>
                      <span className="live-meta num live-submeta">
                        {i.latencyMs != null ? `${fmtMs(i.latencyMs)} latency` : "stopped"}
                        {i.status !== undefined ? " · " : ""}
                        {i.status !== undefined ? (
                          i.errorDetail ? (
                            <button
                              type="button"
                              className={`status-btn ${i.status < 400 ? "ok" : "bad"}`}
                              aria-expanded={expanded.has(i.id)}
                              onClick={() => toggle(i.id)}
                            >
                              {i.status === 499 ? "stopped" : i.status}
                            </button>
                          ) : (
                            <span className={i.status < 400 ? "ok" : "bad"}>{i.status}</span>
                          )
                        ) : null}
                        {bytesLabel}
                      </span>
                    </>
                  )}
                </li>
                {i.errorDetail && expanded.has(i.id) ? (
                  <li className="error-detail-row">
                    <div className="error-detail">{i.errorDetail}</div>
                  </li>
                ) : null}
                </Fragment>
              );
            })}
          </ul>
          {running > 0 ? (
            <p className="muted chart-note">
              During streaming: thinking, output, tools, and tok/s are estimates from streamed text
              (~4 chars/token); input is exact when the stream reports it, otherwise estimated from request size.
              Exact counts replace them on completion; the thinking/tools split stays estimated unless the
              provider reports reasoning tokens.
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}
export default function Page() {
  const { token, signOut } = useAuth();
  const [range, setRange] = useState<RangeKey>("7d");
  const [customFrom, setCustomFrom] = useState(() => toLocalInput(Date.now() - 3_600_000));
  const [customTo, setCustomTo] = useState(() => toLocalInput(Date.now()));
  const [appliedCustom, setAppliedCustom] = useState<{ from: number; to: number } | null>(null);
  const [data, setData] = useState<DashboardData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [chartMode, setChartMode] = useState<"cumulative" | "buckets">("cumulative");
  const [expandedRow, setExpandedRow] = useState<string | null>(null);
  const [recentPage, setRecentPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [liveItems, setLiveItems] = useState<LiveItem[]>([]);
  const [speedHistory, setSpeedHistory] = useState<SpeedHistoryPoint[]>([]);
  const [toolUses, setToolUses] = useState<ToolUsePoint[]>([]);
  const [liveStatus, setLiveStatus] = useState<"connecting" | "live" | "closed">("connecting");
  const [now, setNow] = useState(() => Date.now());
  const loadRef = useRef<() => void>(() => undefined);

  const load = useCallback(async (t: string, rk: RangeKey, fromMs?: number, toMs?: number) => {
    setLoading(true);
    try {
      const result = await fetchDashboard(t, rk, fromMs, toMs);
      setData(result);
      setError(null);
      setUpdatedAt(new Date());
    } catch (e) {
      if (e instanceof Error && e.message === "unauthorized") {
        void signOut();
      } else {
        setError(e instanceof Error ? e.message : "Failed to load dashboard data.");
      }
    } finally {
      setLoading(false);
    }
  }, [signOut]);

  useEffect(() => {
    if (token) void load(token, range, appliedCustom?.from, appliedCustom?.to);
  }, [token, range, appliedCustom, load]);

  useEffect(() => {
    if (!token) return;
    const id = setInterval(() => loadRef.current(), 5_000);
    return () => clearInterval(id);
  }, [token]);

  useEffect(() => {
    loadRef.current = () => {
      if (token) void load(token, range, appliedCustom?.from, appliedCustom?.to);
    };
  });

  // Fallback while the WebSocket is down: poll stats/recent every 3s so
  // completions still appear promptly (in-flight detail needs the socket).
  useEffect(() => {
    if (!token || liveStatus === "live") return;
    const id = setInterval(() => loadRef.current(), 3000);
    return () => clearInterval(id);
  }, [token, liveStatus]);

  // 1s clock for in-flight elapsed timers.
  useEffect(() => {
    if (!token) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [token]);

  // Live feed over WebSocket; reconnects automatically.
  useEffect(() => {
    if (!token) return;
    let ws: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let closed = false;
    const url = `${API_URL.replace(/^https:\/\//, "wss://").replace(/^http:\/\//, "ws://")}/api/live?token=${encodeURIComponent(token)}`;

    const handle = (ev: Record<string, unknown>) => {
      if (ev.type === "speed-history") {
        const points = Array.isArray(ev.points)
          ? ev.points
              .map((p) => p as { t?: unknown; v?: unknown; tool?: unknown })
              .map((p) => ({
                t: Number(p.t),
                v: Number(p.v),
                tool: Math.max(0, Number(p.tool) || 0),
              }))
              .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.v))
          : [];
        const uses = Array.isArray(ev.toolUses)
          ? ev.toolUses
              .map((u) => u as { t?: unknown; name?: unknown })
              .map((u) => ({ t: Number(u.t), name: String(u.name ?? "").trim() }))
              .filter((u) => Number.isFinite(u.t) && u.name.length > 0)
          : [];
        setSpeedHistory(points);
        setToolUses(uses);
        return;
      }
      if (ev.type === "speed") {
        const t = Number(ev.t), v = Math.max(0, Number(ev.v) || 0);
        const tool = Math.max(0, Number(ev.tool) || 0);
        if (!Number.isFinite(t)) return;
        setSpeedHistory((prev) => {
          if (prev.length && t < prev[prev.length - 1].t) return prev;
          const next = prev.length && prev[prev.length - 1].t === t
            ? [...prev.slice(0, -1), { t, v, tool }]
            : [...prev, { t, v, tool }];
          while (next.length && t - next[0].t > 60_000) next.shift();
          return next;
        });
        return;
      }
      if (ev.type === "tool") {
        const t = Number(ev.t), name = String(ev.name ?? "").trim();
        if (!Number.isFinite(t) || !name) return;
        setToolUses((prev) => {
          if (prev.some((u) => u.t === t && u.name === name)) return prev;
          const next = [...prev, { t, name }];
          while (next.length && t - next[0].t > 60_000) next.shift();
          return next;
        });
        return;
      }
      const id = String(ev.id ?? "");
      if (!id) return;
      const sessionId = typeof ev.sessionId === "string" && ev.sessionId ? ev.sessionId : null;
      const itemId = sessionId ? `session:${sessionId}` : id;
      const matchesItem = (i: LiveItem) => (sessionId ? i.sessionId === sessionId : i.id === itemId);
      if (ev.type === "started") {
        setLiveItems((prev) => {
          const fresh: LiveItem = {
            id: itemId, sessionId, ts: Number(ev.ts), model: (ev.model as string | null) ?? null,
            keyLabel: String(ev.keyLabel ?? "default"), path: String(ev.path ?? ""),
            stream: Boolean(ev.stream), state: "running", ttftMs: null, chunks: 0, chars: 0,
            estPromptTokens: (ev.estPromptTokens as number | null) ?? null,
            requestBytes: (ev.requestBytes as number | null) ?? null,
          };
          const idx = prev.findIndex(matchesItem);
          if (idx !== -1) {
            return prev.map((i, n) => (n === idx ? { ...fresh, model: fresh.model ?? i.model } : i));
          }
          return [fresh, ...prev].slice(0, 30);
        });
      } else if (ev.type === "progress") {
        setLiveItems((prev) => {
          const patch = {
            ttftMs: (ev.ttftMs as number | null) ?? null,
            chunks: Number(ev.chunks ?? 0),
            chars: Number(ev.chars ?? 0),
            promptTokens: (ev.promptTokens as number | null) ?? null,
            estPromptTokens: (ev.estPromptTokens as number | null) ?? null,
            completionTokens: (ev.completionTokens as number | null) ?? null,
            requestBytes: (ev.requestBytes as number | null) ?? null,
            responseBytes: (ev.responseBytes as number | null) ?? null,
            estOutTokens: (ev.estOutTokens as number | null) ?? null,
            estRateRecent: (ev.estRateRecent as number | null) ?? null,
            estThinkingTokens: (ev.estThinkingTokens as number | null) ?? null,
            estTextTokens: (ev.estTextTokens as number | null) ?? null,
            estToolTokens: (ev.estToolTokens as number | null) ?? null,
            estThinkingRate: (ev.estThinkingRate as number | null) ?? null,
            estTextRate: (ev.estTextRate as number | null) ?? null,
            estToolRate: (ev.estToolRate as number | null) ?? null,
          };
          const idx = prev.findIndex(matchesItem);
          if (idx === -1) {
            // Request started before this dashboard connected: create the row from progress.
            const fresh: LiveItem = {
              id: itemId, sessionId, ts: Number(ev.ts ?? (Date.now() - Number(ev.elapsedMs ?? 0))),
              model: (ev.model as string | null) ?? null,
              keyLabel: String(ev.keyLabel ?? "default"), path: String(ev.path ?? ""),
              stream: Boolean(ev.stream), state: "running", ...patch,
              promptTokens: patch.promptTokens, estPromptTokens: patch.estPromptTokens,
            };
            return [fresh, ...prev].slice(0, 30);
          }
          return prev.map((i, n) => {
            if (n !== idx) return i;
            if (i.state === "done") {
              return {
                id: itemId, sessionId, ts: Number(ev.ts ?? Date.now()),
                model: (ev.model as string | null) ?? i.model,
                keyLabel: String(ev.keyLabel ?? i.keyLabel), path: String(ev.path ?? i.path),
                stream: Boolean(ev.stream), state: "running", selected: undefined, ...patch,
              } as LiveItem;
            }
            return {
              ...i,
              state: "running",
              ttftMs: patch.ttftMs ?? i.ttftMs,
              chunks: patch.chunks || i.chunks,
              chars: patch.chars || i.chars,
              promptTokens: patch.promptTokens ?? i.promptTokens ?? null,
              estPromptTokens: patch.estPromptTokens ?? i.estPromptTokens ?? null,
              completionTokens: patch.completionTokens ?? i.completionTokens ?? null,
              requestBytes: patch.requestBytes ?? i.requestBytes ?? null,
              responseBytes: patch.responseBytes ?? i.responseBytes ?? null,
              estOutTokens: patch.estOutTokens ?? i.estOutTokens ?? null,
              estRateRecent: patch.estRateRecent ?? i.estRateRecent ?? null,
              estThinkingTokens: patch.estThinkingTokens ?? i.estThinkingTokens ?? null,
              estTextTokens: patch.estTextTokens ?? i.estTextTokens ?? null,
              estToolTokens: patch.estToolTokens ?? i.estToolTokens ?? null,
              estThinkingRate: patch.estThinkingRate ?? i.estThinkingRate ?? null,
              estTextRate: patch.estTextRate ?? i.estTextRate ?? null,
              estToolRate: patch.estToolRate ?? i.estToolRate ?? null,
            };
          });
        });
      } else if (ev.type === "completed") {
        const done = {
          state: "done" as const,
          sessionId,
          model: (ev.model as string | null) ?? null,
          status: Number(ev.status), promptTokens: (ev.promptTokens as number | null) ?? null,
          completionTokens: (ev.completionTokens as number | null) ?? null,
          totalTokens: (ev.totalTokens as number | null) ?? null,
          latencyMs: Number(ev.latencyMs ?? 0), genMs: (ev.genMs as number | null) ?? null,
          ttftMs: (ev.ttftMs as number | null) ?? null,
          errorDetail: (ev.errorDetail as string | null) ?? null,
          requestBytes: (ev.requestBytes as number | null) ?? null,
          responseBytes: (ev.responseBytes as number | null) ?? null,
          reasoningTokens: (ev.reasoningTokens as number | null) ?? null,
          textTokens: (ev.textTokens as number | null) ?? null,
          toolTokens: (ev.toolTokens as number | null) ?? null,
          splitEstimated: Number(ev.splitEstimated ?? 0),
        };
        setLiveItems((prev) => {
          const idx = prev.findIndex(matchesItem);
          if (idx !== -1) {
            return prev.map((i, n) => (n === idx
              ? { ...i, ...done, model: done.model ?? i.model, ttftMs: done.ttftMs ?? i.ttftMs, sessionId: i.sessionId ?? sessionId }
              : i));
          }
          return [{
              id: itemId, ts: Number(ev.ts ?? Date.now()),
              keyLabel: String(ev.keyLabel ?? "default"), path: String(ev.path ?? ""),
              stream: Boolean(ev.stream), chunks: 0, chars: 0, ...done,
            }, ...prev].slice(0, 30);
        });
        loadRef.current();
      }
    };

    const connect = () => {
      setLiveStatus((s) => (s === "live" ? s : "connecting"));
      ws = new WebSocket(url);
      ws.onopen = () => setLiveStatus("live");
      ws.onmessage = (msg) => {
        try { handle(JSON.parse(String(msg.data)) as Record<string, unknown>); } catch { /* malformed event */ }
      };
      ws.onerror = () => ws?.close();
      ws.onclose = () => {
        setLiveStatus("closed");
        if (!closed) retry = setTimeout(connect, 2000);
      };
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible" && ws?.readyState === WebSocket.OPEN) ws.send("sync");
    };
    document.addEventListener("visibilitychange", onVisibility);
    connect();
    return () => {
      closed = true;
      document.removeEventListener("visibilitychange", onVisibility);
      if (retry) clearTimeout(retry);
      ws?.close();
    };
  }, [token]);

  const s = data?.summary;
  const fallbackItems: LiveItem[] = (data?.recent ?? []).slice(0, 50).map((r, i) => {
    const freshRunning = r.status === 0 && now - r.ts < 600_000;
    return {
      id: `db-${r.ts}-${i}`, ts: r.ts, model: r.model, keyLabel: r.key_label, path: r.path,
      stream: r.stream === 1, state: freshRunning ? "running" as const : "done" as const,
      ttftMs: r.ttft_ms, chunks: 0, chars: 0,
      status: r.status === 0 ? undefined : r.status,
      promptTokens: r.prompt_tokens, completionTokens: r.completion_tokens,
      totalTokens: r.total_tokens,
      latencyMs: r.status === 0 ? undefined : r.latency_ms,
      genMs: r.gen_ms,
      errorDetail: r.error_detail ?? (r.status === 0 && !freshRunning ? "No completion recorded — client may have disconnected." : null),
      reasoningTokens: r.reasoning_tokens,
      textTokens: r.text_tokens,
      toolTokens: r.tool_tokens,
      splitEstimated: r.split_estimated,
    };
  });
  // Live events are the source of truth once any have arrived; while connecting
  // or disconnected, fall back to fresh in-flight rows polled from D1.
  const displayItems: LiveItem[] = liveStatus === "live" || liveItems.length > 0
    ? liveItems
    : fallbackItems.filter((i) => i.state === "running").slice(0, 30);

  return (
    <main className="wrap">
      <Sidebar />
      <div className="main-col">
      <header className="page-head">
        <div>
          <h1 className="page-title">Usage</h1>
          <p className="muted page-sub">
            <span className="live-dot" aria-hidden="true" />
            {updatedAt ? `Updated ${updatedAt.toLocaleTimeString()} · refreshes every 5s` : "Loading…"}
            {s && s.missing_usage > 0 ? ` · ${fmt(s.missing_usage)} requests without reported usage` : ""}
          </p>
        </div>
        <div className="range-group" role="group" aria-label="Time range">
          {TOP_RANGES.map((r) => (
            <button
              key={r.key}
              className={range === r.key ? "active" : ""}
              onClick={() => setRange(r.key)}
              aria-pressed={range === r.key}
            >
              {r.label}
            </button>
          ))}
        </div>
      </header>

      {error ? <p className="error banner" role="alert">{error} <button onClick={() => loadRef.current()}>Retry</button></p> : null}
      {loading && !data ? <p className="muted">Loading usage…</p> : null}

      {s ? (
        <>
          <section className="stats" aria-label="Summary">
            <Stat
              label="Total tokens"
              value={fmt(s.total_tokens)}
              sub={`${fmt(s.prompt_tokens)} in · ${fmt(s.completion_tokens)} out · ${fmt(s.reasoning_tokens)} thinking · ${fmt(s.tool_tokens)} tools`}
              foot={
                s.total_tokens > 0 ? (
                  <div className="split" role="img" aria-label={`${fmt(s.prompt_tokens)} input tokens, ${fmt(s.completion_tokens)} output tokens`}>
                    <span className="split-in" style={{ width: `${(s.prompt_tokens / s.total_tokens) * 100}%` }} />
                    <span className="split-out" style={{ width: `${(s.completion_tokens / s.total_tokens) * 100}%` }} />
                  </div>
                ) : undefined
              }
            />
            <Stat
              label="Requests"
              value={fmt(s.requests)}
              sub={s.errors > 0 ? `${fmt(s.errors)} errors · ${fmt1((s.errors / Math.max(1, s.requests)) * 100)}% error rate` : "no errors"}
            />
            <Stat label="Avg throughput" value={s.avg_tps > 0 ? `${fmt1(s.avg_tps)} tok/s` : "—"} sub="completion tokens per second of generation" />
            <Stat label="Avg first token" value={s.avg_ttft_ms > 0 ? fmtMs(s.avg_ttft_ms) : "—"} sub={`avg total latency ${fmtMs(s.avg_latency_ms)}`} />
          </section>

          <LivePanel items={displayItems} status={liveStatus} now={now} history={speedHistory} toolUses={toolUses} />

          {s.requests === 0 ? <Onboarding /> : null}

          <section className="panel">
            <div className="chart-head">
              <div>
                <div className="big-total">{fmtCompact(s.total_tokens)}</div>
                <p className="muted big-sub">
                  {range === "custom" && appliedCustom
                    ? `${fmtStamp(appliedCustom.from)} – ${fmtStamp(appliedCustom.to)}`
                    : RANGE_LABEL[range] ?? ""}
                  {` · ${fmt(s.requests)} requests`}
                </p>
              </div>
              <div className="top-actions">
                <div className="chart-controls">
                  <label htmlFor="chart-range" className="muted">Range</label>
                  <select
                    id="chart-range"
                    className="range-select"
                    value={range}
                    onChange={(e) => {
                      const next = e.target.value as RangeKey;
                      setRange(next);
                      if (next === "custom" && !appliedCustom) {
                        setAppliedCustom({
                          from: fromLocalInput(customFrom) ?? Date.now() - 3_600_000,
                          to: fromLocalInput(customTo) ?? Date.now(),
                        });
                      }
                    }}
                  >
                    {RANGE_OPTIONS.map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}
                  </select>
                  {range === "custom" ? (
                    <div className="custom-range">
                      <input
                        type="datetime-local"
                        aria-label="Custom range start"
                        value={customFrom}
                        onChange={(e) => setCustomFrom(e.target.value)}
                      />
                      <span className="muted">to</span>
                      <input
                        type="datetime-local"
                        aria-label="Custom range end"
                        value={customTo}
                        onChange={(e) => setCustomTo(e.target.value)}
                      />
                      <button
                        type="button"
                        className="apply-range"
                        onClick={() => {
                          const from = fromLocalInput(customFrom);
                          const to = fromLocalInput(customTo);
                          if (from === null || to === null || to <= from) {
                            setError("Custom range needs a start before the end.");
                            return;
                          }
                          setError(null);
                          setAppliedCustom({ from, to });
                        }}
                      >
                        Apply
                      </button>
                    </div>
                  ) : null}
                </div>
                {chartMode === "buckets" ? (
                  <div className="chart-legend">
                    <span><span className="legend-dot" style={{ background: "var(--chart-in)" }} />Input</span>
                    <span><span className="legend-dot" style={{ background: "var(--chart-out)" }} />Output</span>
                    <span className="muted">{fmt(s.prompt_tokens)} in · {fmt(s.completion_tokens)} out</span>
                  </div>
                ) : null}
                <div className="range-group" role="group" aria-label="Chart mode">
                  <button className={chartMode === "cumulative" ? "active" : ""} onClick={() => setChartMode("cumulative")} aria-pressed={chartMode === "cumulative"}>Cumulative</button>
                  <button className={chartMode === "buckets" ? "active" : ""} onClick={() => setChartMode("buckets")} aria-pressed={chartMode === "buckets"}>Per bucket · in/out</button>
                </div>
              </div>
            </div>
            {data && data.timeseries.length > 0 ? (
              <TokenChart series={data.timeseries} mode={chartMode} bucketMs={data.bucketMs ?? 60_000} />
            ) : (
              <p className="empty">No requests in this range yet. Point a client at the proxy and they will show up here.</p>
            )}
            <p className="muted chart-note">
              {chartMode === "cumulative" ? "Cumulative tokens · hover a point for exact counts" : "In/out per bucket · hover a point for exact counts"}
              {data?.bucketMs ? ` · ${bucketNote(data.bucketMs)}` : ""}
            </p>
          </section>

          <div className="two-col">
            <section className="panel">
              <h2>Share by model</h2>
              <ModelShare rows={data?.byModel ?? []} />
            </section>
            <Breakdown title="By client key" rows={(data?.byKey ?? []).map((r) => ({ name: r.key_label ?? "default", requests: r.requests, tokens: r.tokens }))} getName={(r) => r.name} />
          </div>

          <section className="panel">
            <h2>Recent requests</h2>
            {data && data.recent.length > 0 ? (() => {
              const totalRows = data.recent.length;
              const totalPages = Math.max(1, Math.ceil(totalRows / pageSize));
              const currentPage = Math.min(recentPage, totalPages);
              const startIdx = (currentPage - 1) * pageSize;
              const pageRows = data.recent.slice(startIdx, startIdx + pageSize);
              return (
              <>
              <div className="table-scroll">
                <table className="recent-table">
                  <thead>
                    <tr><th>Time</th><th>Model</th><th>Key</th><th>In</th><th>Think</th><th>Text</th><th>Tools</th><th>Out</th><th>Total</th><th>TTFT</th><th>Tok/s</th><th>Latency</th><th>Status</th></tr>
                  </thead>
                  <tbody>
                    {pageRows.map((r, i) => {
                      const rowKey = `${r.ts}-${startIdx + i}`;
                      const isOpen = expandedRow === rowKey;
                      return (
                        <Fragment key={rowKey}>
                          <tr>
                            <td className="num">{fmtStamp(r.ts)}</td>
                            <td title={r.model ?? undefined}>{r.model ?? "—"}</td>
                            <td>{r.key_label}</td>
                            <td className="num">{dash(r.prompt_tokens)}</td>
                            <td className="num">{r.reasoning_tokens == null ? "—" : `${r.split_estimated ? "~" : ""}${fmt(r.reasoning_tokens)}`}</td>
                            <td className="num">{r.text_tokens == null ? "—" : `${r.split_estimated ? "~" : ""}${fmt(r.text_tokens)}`}</td>
                            <td className="num">{r.tool_tokens == null ? "—" : `${r.split_estimated ? "~" : ""}${fmt(r.tool_tokens)}`}</td>
                            <td className="num">{dash(r.completion_tokens)}</td>
                            <td className="num">{dash(r.total_tokens)}</td>
                            <td className="num">{r.ttft_ms === null ? "—" : fmtMs(r.ttft_ms)}</td>
                            <td className="num">{r.completion_tokens !== null && r.gen_ms ? fmt1((r.completion_tokens * 1000) / r.gen_ms) : "—"}</td>
                            <td className="num">{fmtMs(r.latency_ms)}</td>
                            <td>
                              {r.status === 0 ? (
                                <span className={now - r.ts < 600_000 ? "ok" : "bad"}>
                                  {now - r.ts < 600_000 ? "running" : "abandoned"}
                                </span>
                              ) : r.error_detail ? (
                                <button
                                  type="button"
                                  className={`status-btn ${r.status < 400 ? "ok" : "bad"}`}
                                  aria-expanded={isOpen}
                                  onClick={() => setExpandedRow(isOpen ? null : rowKey)}
                                >
                                  {r.status === 499 ? "stopped" : r.status}
                                </button>
                              ) : (
                                <span className={r.status < 400 ? "ok" : "bad"}>{r.status}</span>
                              )}
                            </td>
                          </tr>
                          {r.error_detail && isOpen ? (
                            <tr className="error-row">
                              <td colSpan={13}>
                                <div className="error-detail">{r.error_detail}</div>
                              </td>
                            </tr>
                          ) : null}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="table-footer">
                <span className="muted">
                  Showing {startIdx + 1}–{Math.min(startIdx + pageSize, totalRows)} of {fmt(totalRows)}
                </span>
                <div className="pagination">
                  <label className="page-size">
                    <span className="muted">Rows</span>
                    <select
                      value={pageSize}
                      onChange={(e) => { setPageSize(Number(e.target.value)); setRecentPage(1); }}
                      aria-label="Rows per page"
                    >
                      {[25, 50].map((n) => <option key={n} value={n}>{n}</option>)}
                    </select>
                  </label>
                  <button
                    type="button"
                    className="page-btn"
                    disabled={currentPage <= 1}
                    onClick={() => setRecentPage(currentPage - 1)}
                  >
                    Prev
                  </button>
                  <span className="page-info muted">
                    Page {currentPage} of {totalPages}
                  </span>
                  <button
                    type="button"
                    className="page-btn"
                    disabled={currentPage >= totalPages}
                    onClick={() => setRecentPage(currentPage + 1)}
                  >
                    Next
                  </button>
                </div>
              </div>
              </>
              );
            })() : (
              <p className="empty">No requests logged in this range.</p>
            )}
          </section>
        </>
      ) : null}
      </div>
    </main>
  );
}
