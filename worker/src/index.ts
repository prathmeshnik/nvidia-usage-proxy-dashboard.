import { DurableObject } from "cloudflare:workers";

interface Env {
  NVIDIA_API_KEY: string;
  // Comma-separated "label:key" pairs, e.g. "opencode:sk-proxy-xxx,laptop:sk-proxy-yyy".
  // A bare key without a label is named "default".
  PROXY_API_KEY: string;
  // Public Firebase project id (a Worker var, not a secret).
  FIREBASE_PROJECT_ID?: string;
  // Comma-separated owner/admin emails that inherit legacy data.
  ADMIN_EMAILS?: string;
  // Legacy name kept as an alias for ADMIN_EMAILS during migration.
  ALLOWED_EMAILS?: string;
  NVIDIA_BASE_URL?: string;
  DB: D1Database;
  LIVE_FEED: DurableObjectNamespace<LiveFeed>;
}

interface SpeedPoint { t: number; v: number; tool: number }
interface ToolUsePoint { t: number; name: string }

/** Broadcasts proxy activity to connected dashboards. Hibernated when idle. */
export class LiveFeed extends DurableObject {
  private rates = new Map<string, { v: number; tool: number; tools: number; at: number }>();
  private history: SpeedPoint[] = [];
  private toolUses: ToolUsePoint[] = [];
  private lastSample = 0;

  private dropStale(now: number): void {
    while (this.history.length && now - this.history[0].t > 60_000) this.history.shift();
    while (this.toolUses.length && now - this.toolUses[0].t > 60_000) this.toolUses.shift();
    for (const [id, rate] of this.rates) {
      if (now - rate.at > 20_000) this.rates.delete(id);
    }
  }

  private snapshot(now: number): string {
    this.dropStale(now);
    return JSON.stringify({ type: "speed-history", now, points: this.history, toolUses: this.toolUses });
  }

  private record(now: number, force: boolean): SpeedPoint | null {
    this.dropStale(now);
    if (!force && this.lastSample && now - this.lastSample < 200) return null;
    let v = 0, tool = 0;
    for (const rate of this.rates.values()) {
      v += rate.v;
      tool += rate.tool;
    }
    this.lastSample = now;
    const last = this.history[this.history.length - 1];
    if (last && last.t === now) {
      last.v = v;
      last.tool = tool;
      return last;
    }
    const point = { t: now, v, tool };
    this.history.push(point);
    return point;
  }

  async fetch(req: Request): Promise<Response> {
    if (new URL(req.url).pathname === "/push") {
      const msg = await req.text();
      const now = Date.now();
      let speed: SpeedPoint | null = null;
      const toolEvents: ToolUsePoint[] = [];
      try {
        const event = JSON.parse(msg) as {
          type?: string; id?: string; estRateRecent?: unknown; estToolRate?: unknown; toolNames?: unknown;
        };
        const id = typeof event.id === "string" ? event.id : "";
        if ((event.type === "progress" || event.type === "completed") && id) {
          const prev = this.rates.get(id);
          const tools = Array.isArray(event.toolNames)
            ? event.toolNames.filter((name): name is string => typeof name === "string" && name.length > 0)
            : [];
          const seenCount = prev?.tools ?? 0;
          for (const name of tools.slice(seenCount)) {
            const use = { t: now, name };
            toolEvents.push(use);
            this.toolUses.push(use);
          }
          if (event.type === "completed") {
            this.rates.delete(id);
          } else {
            this.rates.set(id, {
              v: Math.max(0, Number(event.estRateRecent) || 0),
              tool: Math.max(0, Number(event.estToolRate) || 0),
              tools: tools.length,
              at: now,
            });
          }
        }
        speed = this.record(now, event.type !== "progress");
      } catch { /* malformed event */ }
      const outgoing = [msg];
      for (const use of toolEvents) outgoing.push(JSON.stringify({ type: "tool", ...use }));
      if (speed) outgoing.push(JSON.stringify({ type: "speed", ...speed }));
      for (const ws of this.ctx.getWebSockets()) {
        for (const payload of outgoing) {
          try { ws.send(payload); } catch { /* socket closing */ }
        }
      }
      return new Response(null, { status: 204 });
    }
    // Don't gate on the Upgrade header: it is absent for HTTP/2 extended-CONNECT
    // WebSockets. WebSocketPair itself throws for non-upgrade requests.
    let pair: WebSocketPair;
    try {
      pair = new WebSocketPair();
    } catch {
      return new Response("expected websocket", { status: 426 });
    }
    this.ctx.acceptWebSocket(pair[1]);
    try { pair[1].send(this.snapshot(Date.now())); } catch { /* socket opening */ }
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    if (typeof message === "string" && message.trim() === "sync") {
      try { ws.send(this.snapshot(Date.now())); } catch { /* socket closing */ }
    }
  }
}

function pushLive(env: Env, ctx: ExecutionContext, userId: number | null, event: Record<string, unknown>): void {
  try {
    const name = userId === null ? "legacy" : `user:${userId}`;
    const stub = env.LIVE_FEED.get(env.LIVE_FEED.idFromName(name));
    const req = new Request("https://live/push", { method: "POST", body: JSON.stringify(event) });
    ctx.waitUntil(stub.fetch(req).then((r) => r.body?.cancel()).catch(() => undefined));
  } catch { /* live feed is best-effort only */ }
}

interface Usage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  completion_tokens_details?: { reasoning_tokens?: number };
  // Anthropic Messages API shape (Claude Code passthrough)
  input_tokens?: number;
  output_tokens?: number;
  output_tokens_details?: { thinking_tokens?: number };
}

interface SplitChars {
  think: number;
  text: number;
  tool: number;
}

interface TokenSplit {
  reasoningTokens?: number | null;
  textTokens?: number | null;
  toolTokens?: number | null;
  splitEstimated?: number;
}

interface LogRow extends TokenSplit {
  ts: number;
  userId?: number | null;
  keyLabel: string;
  path: string;
  model: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  status: number;
  latencyMs: number;
  ttftMs: number | null;
  genMs: number | null;
  stream: number;
  errorDetail: string | null;
  sessionId?: string | null;
}

function usageReasoningTokens(usage: Usage | null | undefined): number | null {
  const v = usage?.completion_tokens_details?.reasoning_tokens ?? usage?.output_tokens_details?.thinking_tokens;
  return v != null ? v : null;
}

/** Splits completion tokens into reasoning / visible text / tool-call args.
 *  Exact reasoning from usage when the provider reports it; otherwise all
 *  buckets are estimated from streamed character counts (~4 chars/token). */
function tokenSplit(
  completionTokens: number | null,
  reasoningExact: number | null,
  counts: SplitChars,
  completionEstimated = false,
): TokenSplit {
  const est = (n: number) => Math.round(n / 4);
  if (completionTokens != null) {
    const reasoning = Math.min(reasoningExact ?? est(counts.think), completionTokens);
    const tool = Math.min(est(counts.tool), completionTokens - reasoning);
    const text = completionTokens - reasoning - tool;
    const estimated = completionEstimated || (reasoningExact === null && counts.think > 0) || counts.tool > 0;
    return { reasoningTokens: reasoning, textTokens: text, toolTokens: tool, splitEstimated: estimated ? 1 : 0 };
  }
  if (reasoningExact === null && counts.think === 0 && counts.text === 0 && counts.tool === 0) {
    return { reasoningTokens: null, textTokens: null, toolTokens: null, splitEstimated: 0 };
  }
  return {
    reasoningTokens: reasoningExact ?? est(counts.think),
    textTokens: est(counts.text),
    toolTokens: est(counts.tool),
    splitEstimated: 1,
  };
}

/** Character counts by kind for a non-streaming response body. */
function responseSplitChars(parsed: unknown): SplitChars {
  const counts: SplitChars = { think: 0, text: 0, tool: 0 };
  if (!parsed || typeof parsed !== "object") return counts;
  const obj = parsed as Record<string, unknown>;
  // Anthropic Messages shape: content is an array of typed blocks.
  if (Array.isArray(obj.content)) {
    for (const block of obj.content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type === "thinking") counts.think += sumStringLengths(b.thinking);
      else if (b.type === "text") counts.text += sumStringLengths(b.text);
      else if (b.type === "tool_use") counts.tool += sumStringLengths(b.input);
    }
    return counts;
  }
  // OpenAI Chat Completions shape.
  const choices = obj.choices as { message?: Record<string, unknown> }[] | undefined;
  const msg = choices?.[0]?.message;
  if (msg) {
    counts.text += sumStringLengths(msg.content);
    counts.think += sumStringLengths(msg.reasoning_content) + sumStringLengths(msg.reasoning);
    const toolCalls = msg.tool_calls as { function?: { arguments?: unknown } }[] | undefined;
    for (const tc of toolCalls ?? []) counts.tool += sumStringLengths(tc.function?.arguments);
  }
  return counts;
}

/** One-line, length-capped upstream error text (message only, never bodies/prompts). */
function cleanErrorDetail(status: number, message: string): string {
  const msg = message.replace(/\s+/g, " ").trim().slice(0, 480) || "unknown error";
  return `${status}: ${msg}`.slice(0, 500);
}

function sumStringLengths(v: unknown): number {
  if (typeof v === "string") return v.length;
  if (Array.isArray(v)) return v.reduce((n, item) => n + sumStringLengths(item), 0);
  if (v && typeof v === "object") return Object.values(v as Record<string, unknown>).reduce((n, item) => n + sumStringLengths(item), 0);
  return 0;
}

function deltaTextLength(v: unknown): number {
  if (typeof v === "string") return v.length;
  if (Array.isArray(v)) return v.reduce((n, item) => n + deltaTextLength(item), 0);
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return deltaTextLength(o.text) + deltaTextLength(o.content) + deltaTextLength(o.value);
  }
  return 0;
}

/** Rough prompt-size estimate for live display only; exact counts arrive in final usage. */
function estimatePromptTokens(parsed: Record<string, unknown>): number | null {
  const total = sumStringLengths(parsed.messages) + sumStringLengths(parsed.system)
    + sumStringLengths(parsed.input) + sumStringLengths(parsed.tools);
  return total > 0 ? Math.round(total / 4) : null;
}

function errorMessageOf(data: unknown, fallback: string): string {
  if (data && typeof data === "object") {
    const e = (data as { error?: { message?: unknown; type?: unknown }; message?: unknown }).error;
    const raw = e?.message ?? (data as { message?: unknown }).message;
    if (typeof raw === "string" && raw.trim()) {
      const type = typeof e?.type === "string" && e.type ? ` (${e.type})` : "";
      return `${raw}${type}`;
    }
  }
  return fallback;
}

const CORS_HEADERS = {
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
};

// Only the landing and dashboard origins may call the API from a browser.
const TRUSTED_ORIGINS = [
  "https://nvidia.madebynik.in",
  "https://www.nvidia.madebynik.in",
];

function isLocalDevHost(url: URL): boolean {
  return url.hostname === "localhost" || url.hostname === "127.0.0.1";
}

function localOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    return u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1");
  } catch {
    return false;
  }
}

function originAllowed(req: Request, url: URL): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  if (TRUSTED_ORIGINS.includes(origin)) return true;
  return isLocalDevHost(url) && localOrigin(origin);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

interface VerifiedIdentity {
  uid: string;
  email: string;
  name: string | null;
  picture: string | null;
}

interface DashboardUser extends VerifiedIdentity {
  id: number;
  role: string;
}

interface FirebaseClaims {
  sub?: unknown;
  email?: unknown;
  email_verified?: unknown;
  name?: unknown;
  picture?: unknown;
  aud?: unknown;
  iss?: unknown;
  exp?: unknown;
  iat?: unknown;
}

type VerifyResult =
  | { ok: true; user: VerifiedIdentity }
  | { ok: false; status: 401 | 403; code: string; message: string };

const FIREBASE_JWKS_URL = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
let firebaseJwks: { at: number; keys: Map<string, CryptoKey> } | null = null;

function base64UrlToBytes(part: string): Uint8Array {
  const b64 = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function firebaseKeys(force = false): Promise<Map<string, CryptoKey>> {
  if (!force && firebaseJwks && Date.now() - firebaseJwks.at < 3_600_000) return firebaseJwks.keys;
  const res = await fetch(FIREBASE_JWKS_URL);
  if (!res.ok) throw new Error(`firebase jwks returned ${res.status}`);
  const data = (await res.json()) as { keys?: (JsonWebKey & { kid?: string })[] };
  const keys = new Map<string, CryptoKey>();
  for (const jwk of data.keys ?? []) {
    if (!jwk.kid || jwk.kty !== "RSA") continue;
    const key = await crypto.subtle.importKey(
      "jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"],
    );
    keys.set(jwk.kid, key);
  }
  firebaseJwks = { at: Date.now(), keys };
  return keys;
}

const unauthorized = (message = "Sign in required."): VerifyResult => ({
  ok: false, status: 401, code: "unauthorized", message,
});

/** Verifies a Firebase Auth ID token against Google's public JWKS. */
async function verifyFirebaseToken(token: string, env: Env): Promise<VerifyResult> {
  const projectId = env.FIREBASE_PROJECT_ID?.trim() ?? "";
  if (!projectId || /^replace/i.test(projectId)) {
    return { ok: false, status: 403, code: "not_configured", message: "Firebase project is not configured on the Worker." };
  }
  const parts = token.split(".");
  if (parts.length !== 3) return unauthorized();
  let header: { alg?: unknown; kid?: unknown };
  let claims: FirebaseClaims;
  try {
    header = JSON.parse(new TextDecoder().decode(base64UrlToBytes(parts[0]))) as typeof header;
    claims = JSON.parse(new TextDecoder().decode(base64UrlToBytes(parts[1]))) as FirebaseClaims;
  } catch {
    return unauthorized();
  }
  if (header.alg !== "RS256" || typeof header.kid !== "string") return unauthorized();
  try {
    let key = (await firebaseKeys()).get(header.kid);
    if (!key) key = (await firebaseKeys(true)).get(header.kid);
    if (!key) return unauthorized();
    const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5", key, base64UrlToBytes(parts[2]), signed,
    );
    if (!valid) return unauthorized();
  } catch (e) {
    console.error("firebase token verification failed", e);
    return unauthorized("Could not verify sign-in. Try again.");
  }

  const now = Math.floor(Date.now() / 1000);
  const exp = Number(claims.exp);
  const iat = Number(claims.iat);
  if (!Number.isFinite(exp) || exp <= now || !Number.isFinite(iat) || iat > now + 300) return unauthorized();
  if (claims.aud !== projectId) return unauthorized();
  if (claims.iss !== `https://securetoken.google.com/${projectId}`) return unauthorized();

  const uid = typeof claims.sub === "string" ? claims.sub : "";
  const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
  if (!uid || !email) return unauthorized();
  if (claims.email_verified !== true) {
    return { ok: false, status: 403, code: "email_not_verified", message: "Verify your email address, then sign in again." };
  }
  return {
    ok: true,
    user: {
      uid,
      email,
      name: typeof claims.name === "string" ? claims.name : null,
      picture: typeof claims.picture === "string" ? claims.picture : null,
    },
  };
}

function adminEmails(env: Env): string[] {
  return (env.ADMIN_EMAILS ?? env.ALLOWED_EMAILS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
}

async function claimLegacyData(env: Env, userId: number): Promise<void> {
  try {
    await env.DB.batch([
      env.DB.prepare("UPDATE logs SET user_id = ? WHERE user_id IS NULL").bind(userId),
      env.DB.prepare("UPDATE api_keys SET user_id = ? WHERE user_id IS NULL").bind(userId),
      env.DB.prepare(
        `INSERT OR IGNORE INTO user_settings (user_id, key, value, updated_at)
         SELECT ?, key, value, updated_at FROM settings WHERE key = ?`,
      ).bind(userId, "nvidia_api_key"),
      env.DB.prepare("DELETE FROM settings WHERE key = ?").bind("nvidia_api_key"),
    ]);
  } catch (e) {
    console.error("legacy data claim failed", e);
  }
}

/** Creates the account on first sign-in; every verified user gets their own workspace. */
async function provisionUser(env: Env, identity: VerifiedIdentity): Promise<DashboardUser> {
  const now = Date.now();
  const role = adminEmails(env).includes(identity.email.toLowerCase()) ? "admin" : "user";
  const row = await env.DB.prepare(
    `INSERT INTO users (firebase_uid, email, name, picture, role, created_at, last_login_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(firebase_uid) DO UPDATE SET
       email = excluded.email, name = excluded.name, picture = excluded.picture,
       role = CASE WHEN excluded.role = 'admin' THEN 'admin' ELSE users.role END,
       last_login_at = excluded.last_login_at
     RETURNING id, role`,
  ).bind(identity.uid, identity.email, identity.name, identity.picture, role, now, now).first<{
    id: number; role: string;
  }>();
  if (!row) throw new Error("user provisioning returned no row");
  if (row.role === "admin") await claimLegacyData(env, row.id);
  return { ...identity, id: row.id, role: row.role };
}

/** Returns the signed-in user, or the error response to return immediately. */
async function requireUser(req: Request, env: Env): Promise<DashboardUser | Response> {
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return json({ error: "unauthorized", message: "Sign in required." }, 401);
  const result = await verifyFirebaseToken(token, env);
  if (!result.ok) return json({ error: result.code, message: result.message }, result.status);
  return provisionUser(env, result.user);
}

async function legacyOwnerId(env: Env): Promise<number | null> {
  try {
    const row = await env.DB.prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1")
      .first<{ id: number }>();
    return row?.id ?? null;
  } catch {
    return null;
  }
}

async function dbProxyKey(env: Env, supplied: string): Promise<{ label: string; userId: number | null } | null> {
  const hash = await sha256Hex(supplied);
  const row = await env.DB.prepare(
    "SELECT label, user_id FROM api_keys WHERE kind = 'proxy' AND key_hash = ? AND enabled = 1",
  ).bind(hash).first<{ label: string; user_id: number | null }>();
  if (!row) return null;
  return { label: row.label, userId: row.user_id ?? await legacyOwnerId(env) };
}

const NVIDIA_KEY_SETTING = "nvidia_api_key";

async function storedNvidiaKey(env: Env, userId: number): Promise<string | null> {
  try {
    const row = await env.DB.prepare("SELECT value FROM user_settings WHERE user_id = ? AND key = ?")
      .bind(userId, NVIDIA_KEY_SETTING)
      .first<{ value: string }>();
    return row?.value || null;
  } catch (e) {
    console.error("nvidia key lookup failed", e);
    return null;
  }
}

async function legacyStoredNvidiaKey(env: Env): Promise<string | null> {
  try {
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?")
      .bind(NVIDIA_KEY_SETTING)
      .first<{ value: string }>();
    return row?.value || null;
  } catch {
    return null;
  }
}

async function nvidiaKeyFor(env: Env, userId: number | null): Promise<string> {
  if (userId !== null) {
    const stored = await storedNvidiaKey(env, userId);
    if (stored) return stored;
    const user = await env.DB.prepare("SELECT role FROM users WHERE id = ?").bind(userId).first<{ role: string }>();
    return user?.role === "admin" ? (env.NVIDIA_API_KEY ?? "") : "";
  }
  return (await legacyStoredNvidiaKey(env)) ?? env.NVIDIA_API_KEY ?? "";
}

function parseProxyKeys(raw: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const i = part.indexOf(":");
    if (i > 0) map.set(part.slice(i + 1).trim(), part.slice(0, i).trim());
    else map.set(part, "default");
  }
  return map;
}

async function log(env: Env, row: LogRow): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO logs (ts, user_id, key_label, path, model, prompt_tokens, completion_tokens,
        total_tokens, status, latency_ms, ttft_ms, gen_ms, stream, error_detail,
        reasoning_tokens, text_tokens, tool_tokens, split_estimated, session_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        row.ts, row.userId ?? null, row.keyLabel, row.path, row.model, row.promptTokens, row.completionTokens,
        row.totalTokens, row.status, row.latencyMs, row.ttftMs, row.genMs, row.stream, row.errorDetail,
        row.reasoningTokens ?? null, row.textTokens ?? null, row.toolTokens ?? null, row.splitEstimated ?? 0,
        row.sessionId ?? null,
      )
      .run();
  } catch (e) {
    // Logging must never break the proxied request.
    console.error("log failed", e);
  }
}

/** Inserts the in-flight row (status 0) so dashboards can show running requests
 *  via polling even if a WebSocket event is missed. Returns the row id. */
async function insertStart(env: Env, row: LogRow): Promise<number | null> {
  try {
    const res = await env.DB.prepare(
      `INSERT INTO logs (ts, user_id, key_label, path, model, prompt_tokens, completion_tokens,
        total_tokens, status, latency_ms, ttft_ms, gen_ms, stream, error_detail,
        reasoning_tokens, text_tokens, tool_tokens, split_estimated, session_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        row.ts, row.userId ?? null, row.keyLabel, row.path, row.model, row.promptTokens, row.completionTokens,
        row.totalTokens, row.status, row.latencyMs, row.ttftMs, row.genMs, row.stream, row.errorDetail,
        row.reasoningTokens ?? null, row.textTokens ?? null, row.toolTokens ?? null, row.splitEstimated ?? 0,
        row.sessionId ?? null,
      )
      .run();
    return res.meta.last_row_id ?? null;
  } catch (e) {
    console.error("insert start failed", e);
    return null;
  }
}

async function finishLog(env: Env, id: number | null, row: LogRow): Promise<void> {
  if (id === null) {
    await log(env, row);
    return;
  }
  try {
    await env.DB.prepare(
      `UPDATE logs SET model = ?, prompt_tokens = ?, completion_tokens = ?, total_tokens = ?,
        status = ?, latency_ms = ?, ttft_ms = ?, gen_ms = ?, error_detail = ?,
        reasoning_tokens = ?, text_tokens = ?, tool_tokens = ?, split_estimated = ? WHERE id = ?`,
    )
      .bind(
        row.model, row.promptTokens, row.completionTokens, row.totalTokens,
        row.status, row.latencyMs, row.ttftMs, row.genMs, row.errorDetail,
        row.reasoningTokens ?? null, row.textTokens ?? null, row.toolTokens ?? null, row.splitEstimated ?? 0, id,
      )
      .run();
  } catch (e) {
    console.error("finish log failed", e);
  }
}

const RANGE_SPECS: Record<string, { ms: number; bucketMs: number }> = {
  "15m": { ms: 15 * 60_000, bucketMs: 30_000 },
  "30m": { ms: 30 * 60_000, bucketMs: 60_000 },
  "45m": { ms: 45 * 60_000, bucketMs: 60_000 },
  "1h": { ms: 3_600_000, bucketMs: 120_000 },
  "2h": { ms: 7_200_000, bucketMs: 300_000 },
  "3h": { ms: 10_800_000, bucketMs: 300_000 },
  "6h": { ms: 21_600_000, bucketMs: 600_000 },
  "12h": { ms: 43_200_000, bucketMs: 1_800_000 },
  "24h": { ms: 86_400_000, bucketMs: 3_600_000 },
  "7d": { ms: 604_800_000, bucketMs: 21_600_000 },
  "30d": { ms: 2_592_000_000, bucketMs: 86_400_000 },
  "90d": { ms: 7_776_000_000, bucketMs: 86_400_000 },
  "all": { ms: 0, bucketMs: 86_400_000 },
};

const CUSTOM_BUCKETS = [
  30_000, 60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000,
  3_600_000, 7_200_000, 10_800_000, 21_600_000, 43_200_000, 86_400_000,
];

async function dashboard(req: Request, env: Env): Promise<Response> {
  const auth = await requireUser(req, env);
  if (auth instanceof Response) return auth;
  const params = new URL(req.url).searchParams;
  const now = Date.now();
  let start: number;
  let end = now;
  let bucketMs: number;
  let rangeKey: string;
  // Client sends its offset in minutes east of UTC so buckets start on local
  // clock boundaries (e.g. midnight IST, not midnight UTC).
  const rawOffset = Number(params.get("tzOffset") ?? "0");
  const tzOffsetMs = Math.max(-840, Math.min(840, Number.isFinite(rawOffset) ? Math.round(rawOffset) : 0)) * 60_000;

  const rawFrom = params.get("from");
  const rawTo = params.get("to");
  if (rawFrom !== null && rawTo !== null) {
    const from = Number(rawFrom);
    const to = Number(rawTo);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || from < 0) {
      return json({ error: "invalid custom range" }, 400);
    }
    start = from;
    end = to;
    const span = end - start;
    bucketMs = CUSTOM_BUCKETS.find((b) => span / b <= 40) ?? 86_400_000;
    rangeKey = "custom";
  } else {
    let key = params.get("range");
    if (!key) {
      const days = Number(params.get("days") ?? "7");
      key = days === 0 ? "all" : days === 1 ? "24h" : days === 7 ? "7d" : days === 30 ? "30d" : days === 90 ? "90d" : "7d";
    }
    const spec = RANGE_SPECS[key] ?? RANGE_SPECS["7d"];
    rangeKey = RANGE_SPECS[key] ? key : "7d";
    start = rangeKey === "all" ? 0 : now - spec.ms;
    bucketMs = spec.bucketMs;
  }

  // Exclude model discovery noise. Stale status-0 rows stay visible as
  // abandoned requests instead of making a time range look empty.
  const where = "ts >= ? AND ts <= ? AND user_id = ? AND path NOT LIKE '/v1/models%'";

  const [summary, timeseries, byModel, byKey, recent] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) AS requests,
              COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
              COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
              COALESCE(SUM(total_tokens), 0) AS total_tokens,
              COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
              COALESCE(SUM(tool_tokens), 0) AS tool_tokens,
              COALESCE(AVG(CASE WHEN status <> 0 THEN latency_ms END), 0) AS avg_latency_ms,
              COALESCE(AVG(ttft_ms), 0) AS avg_ttft_ms,
              COALESCE(AVG(CASE WHEN gen_ms > 0 THEN completion_tokens * 1000.0 / gen_ms END), 0) AS avg_tps,
              COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END), 0) AS errors,
              COALESCE(SUM(CASE WHEN status <> 0 AND total_tokens IS NULL THEN 1 ELSE 0 END), 0) AS missing_usage
       FROM logs WHERE ${where}`,
    ).bind(start, end, auth.id).first(),
    env.DB.prepare(
      `SELECT CAST((ts + ?) / ? AS INTEGER) * ? - ? AS bucket_ts,
              COUNT(*) AS requests, COALESCE(SUM(total_tokens), 0) AS tokens,
              COALESCE(SUM(prompt_tokens), 0) AS in_tokens,
              COALESCE(SUM(completion_tokens), 0) AS out_tokens
       FROM logs WHERE ${where} GROUP BY bucket_ts ORDER BY bucket_ts`,
    ).bind(tzOffsetMs, bucketMs, bucketMs, tzOffsetMs, start, end, auth.id).all<{
      bucket_ts: number; requests: number; tokens: number; in_tokens: number; out_tokens: number;
    }>(),
    env.DB.prepare(
      `SELECT COALESCE(model, 'unknown') AS model, COUNT(*) AS requests,
              COALESCE(SUM(total_tokens), 0) AS tokens,
              COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
              COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
              COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
              COALESCE(SUM(tool_tokens), 0) AS tool_tokens,
              COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END), 0) AS errors,
              COALESCE(AVG(ttft_ms), 0) AS avg_ttft_ms,
              COALESCE(AVG(CASE WHEN gen_ms > 0 THEN completion_tokens * 1000.0 / gen_ms END), 0) AS avg_tps,
              MAX(ts) AS last_ts
       FROM logs WHERE ${where} GROUP BY model ORDER BY tokens DESC, requests DESC LIMIT 500`,
    ).bind(start, end, auth.id).all(),
    env.DB.prepare(
      `SELECT key_label, COUNT(*) AS requests, COALESCE(SUM(total_tokens), 0) AS tokens
       FROM logs WHERE ${where} GROUP BY key_label ORDER BY tokens DESC`,
    ).bind(start, end, auth.id).all(),
    env.DB.prepare(
      `SELECT ts, key_label, path, model, prompt_tokens, completion_tokens, total_tokens,
              status, latency_ms, ttft_ms, gen_ms, stream, error_detail,
              reasoning_tokens, text_tokens, tool_tokens, split_estimated, session_id
       FROM logs WHERE ${where} ORDER BY ts DESC LIMIT 200`,
    ).bind(start, end, auth.id).all(),
  ]);

  // Zero-fill missing buckets so the chart always has a continuous axis.
  const byBucket = new Map(timeseries.results.map((r) => [r.bucket_ts, r]));
  const endBucket = Math.floor((end + tzOffsetMs) / bucketMs) * bucketMs - tzOffsetMs;
  let startBucket: number;
  if (rangeKey === "all") {
    const first = timeseries.results[0]?.bucket_ts ?? endBucket;
    startBucket = Math.max(first, endBucket - 365 * 86_400_000);
  } else {
    const bucketCount = Math.max(1, Math.ceil((end - start) / bucketMs));
    startBucket = endBucket - (bucketCount - 1) * bucketMs;
  }
  const filledSeries: { ts: number; requests: number; tokens: number; in_tokens: number; out_tokens: number }[] = [];
  if (timeseries.results.length > 0) {
    for (let b = startBucket; b <= endBucket; b += bucketMs) {
      const row = byBucket.get(b);
      filledSeries.push({
        ts: b,
        requests: row?.requests ?? 0,
        tokens: row?.tokens ?? 0,
        in_tokens: row?.in_tokens ?? 0,
        out_tokens: row?.out_tokens ?? 0,
      });
    }
  }

  return json({
    rangeDays: rangeKey === "all" ? 0 : rangeKey === "24h" ? 1 : rangeKey === "7d" ? 7 : rangeKey === "30d" ? 30 : rangeKey === "90d" ? 90 : 1,
    rangeKey,
    bucketMs,
    summary,
    timeseries: filledSeries,
    byModel: byModel.results,
    byKey: byKey.results,
    recent: recent.results,
  });
}

interface ApiKeyRow {
  id: number;
  user_id: number | null;
  kind: string;
  label: string;
  key_hash: string;
  key_prefix: string;
  key_value: string | null;
  enabled: number;
  created_at: number;
}

async function getSettings(req: Request, env: Env): Promise<Response> {
  const auth = await requireUser(req, env);
  if (auth instanceof Response) return auth;

  const keys = await env.DB.prepare(
    `SELECT k.id, k.kind, k.label, k.key_hash, k.key_prefix, k.key_value, k.enabled, k.created_at,
            COUNT(l.id) AS requests, COALESCE(SUM(l.total_tokens), 0) AS tokens, MAX(l.ts) AS last_used_at
     FROM api_keys k
     LEFT JOIN logs l ON l.user_id = k.user_id AND l.key_label = k.label
     WHERE k.kind = 'proxy' AND k.user_id = ?
     GROUP BY k.id ORDER BY k.created_at`,
  ).bind(auth.id).all<ApiKeyRow & { requests: number; tokens: number; last_used_at: number | null }>();

  const hasStoredNvidiaKey = Boolean(await storedNvidiaKey(env, auth.id));
  const nvidiaKeySource = hasStoredNvidiaKey
    ? "dashboard"
    : auth.role === "admin" && env.NVIDIA_API_KEY
      ? "env"
      : "none";

  return json({
    keys: keys.results.map((k) => ({
      id: k.id, kind: k.kind, label: k.label, keyPrefix: k.key_prefix, key: k.key_value,
      enabled: k.enabled === 1, createdAt: k.created_at,
      requests: k.requests, tokens: k.tokens, lastUsedAt: k.last_used_at,
      isCurrent: false,
    })),
    env: {
      nvidiaKeyConfigured: nvidiaKeySource !== "none",
      nvidiaKeySource,
      proxyKeyLabels: auth.role === "admin" ? [...parseProxyKeys(env.PROXY_API_KEY).values()] : [],
    },
  });
}

async function putNvidiaKey(req: Request, env: Env): Promise<Response> {
  const auth = await requireUser(req, env);
  if (auth instanceof Response) return auth;
  let body: { key?: unknown };
  try { body = (await req.json()) as typeof body; } catch { return json({ error: "invalid JSON" }, 400); }
  const key = typeof body.key === "string" ? body.key.trim() : "";
  if (!key || key.length > 512 || /\s/.test(key)) {
    return json({ error: "Enter a single NVIDIA API key with no spaces." }, 400);
  }
  await env.DB.prepare(
    `INSERT INTO user_settings (user_id, key, value, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).bind(auth.id, NVIDIA_KEY_SETTING, key, Date.now()).run();
  modelsCache = null;
  return json({ ok: true });
}

async function deleteNvidiaKey(req: Request, env: Env): Promise<Response> {
  const auth = await requireUser(req, env);
  if (auth instanceof Response) return auth;
  await env.DB.prepare("DELETE FROM user_settings WHERE user_id = ? AND key = ?")
    .bind(auth.id, NVIDIA_KEY_SETTING).run();
  modelsCache = null;
  return json({ ok: true });
}

async function createKey(req: Request, env: Env): Promise<Response> {
  const auth = await requireUser(req, env);
  if (auth instanceof Response) return auth;
  let body: { kind?: unknown; label?: unknown };
  try { body = (await req.json()) as typeof body; } catch { return json({ error: "invalid JSON" }, 400); }
  const kind = body.kind === "proxy" ? "proxy" : null;
  const label = typeof body.label === "string" ? body.label.trim() : "";
  if (!kind || !/^[A-Za-z0-9 _-]{1,40}$/.test(label)) {
    return json({ error: "kind must be proxy and label 1-40 chars (letters, numbers, space, _ or -)" }, 400);
  }
  const key = `sk-proxy-${randomHex(24)}`;
  try {
    await env.DB.prepare(
      "INSERT INTO api_keys (user_id, kind, label, key_hash, key_prefix, key_value, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).bind(auth.id, kind, label, await sha256Hex(key), key.slice(0, 14), key, Date.now()).run();
  } catch {
    return json({ error: `a ${kind} key named "${label}" already exists` }, 409);
  }
  // Settings can reveal this value later; proxy auth still uses the hash.
  return json({ key, kind, label, keyPrefix: key.slice(0, 14) }, 201);
}

async function patchKey(req: Request, env: Env, id: number): Promise<Response> {
  const auth = await requireUser(req, env);
  if (auth instanceof Response) return auth;
  let body: { enabled?: unknown };
  try { body = (await req.json()) as typeof body; } catch { return json({ error: "invalid JSON" }, 400); }
  if (typeof body.enabled !== "boolean") return json({ error: "enabled must be a boolean" }, 400);
  const row = await env.DB.prepare("SELECT * FROM api_keys WHERE id = ?").bind(id).first<ApiKeyRow>();
  if (!row || row.kind !== "proxy" || row.user_id !== auth.id) return json({ error: "not found" }, 404);
  await env.DB.prepare("UPDATE api_keys SET enabled = ? WHERE id = ?").bind(body.enabled ? 1 : 0, id).run();
  return json({ ok: true });
}

async function deleteKey(req: Request, env: Env, id: number): Promise<Response> {
  const auth = await requireUser(req, env);
  if (auth instanceof Response) return auth;
  const row = await env.DB.prepare("SELECT * FROM api_keys WHERE id = ?").bind(id).first<ApiKeyRow>();
  if (!row || row.kind !== "proxy" || row.user_id !== auth.id) return json({ error: "not found" }, 404);
  await env.DB.prepare("DELETE FROM api_keys WHERE id = ?").bind(id).run();
  return json({ ok: true });
}

let modelsCache: { at: number; ids: string[] } | null = null;

async function listModels(req: Request, env: Env): Promise<Response> {
  const auth = await requireUser(req, env);
  if (auth instanceof Response) return auth;
  const key = await nvidiaKeyFor(env, auth.id);
  if (!key) return json({ error: "Add your NVIDIA API key in Settings first." }, 400);
  if (modelsCache && Date.now() - modelsCache.at < 600_000) {
    return json({ models: modelsCache.ids, cached: true });
  }
  const base = (env.NVIDIA_BASE_URL ?? "https://integrate.api.nvidia.com").replace(/\/$/, "");
  const upstream = await fetch(`${base}/v1/models`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  if (!upstream.ok) return json({ error: `upstream models returned ${upstream.status}` }, 502);
  const data = (await upstream.json()) as { data?: { id: string }[] };
  const ids = (data.data ?? []).map((m) => m.id).sort();
  modelsCache = { at: Date.now(), ids };
  return json({ models: ids, cached: false });
}

async function proxy(req: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  const bearer = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  const supplied = bearer || (req.headers.get("x-api-key") ?? "").trim();
  const envLabel = parseProxyKeys(env.PROXY_API_KEY).get(supplied) ?? null;
  let label: string | null = null;
  let userId: number | null = null;
  if (envLabel) {
    label = envLabel;
    userId = await legacyOwnerId(env);
  } else {
    const dbKey = await dbProxyKey(env, supplied);
    if (dbKey) {
      label = dbKey.label;
      userId = dbKey.userId;
    }
  }
  if (!label) return json({ error: { message: "invalid proxy api key", type: "invalid_request_error" } }, 401);
  const upstreamKey = await nvidiaKeyFor(env, userId);
  if (!upstreamKey) {
    return json({ error: { message: "No NVIDIA API key configured for this account. Add one in Settings.", type: "invalid_request_error" } }, 400);
  }
  const live = (event: Record<string, unknown>) => pushLive(env, ctx, userId, event);

  const start = Date.now();
  const reqId = crypto.randomUUID();
  const localLog = ["localhost", "127.0.0.1", "::1", "0.0.0.0"].includes(url.hostname);
  const rawSession = req.headers.get("x-opencode-session") ?? req.headers.get("x-opencode-session-id")
    ?? req.headers.get("x-session-id") ?? req.headers.get("x-session-affinity") ?? "";
  const sessionId = rawSession.trim().slice(0, 120) || null;
  const base = (env.NVIDIA_BASE_URL ?? "https://integrate.api.nvidia.com").replace(/\/$/, "");

  let bodyText: string | undefined;
  let model: string | null = null;
  let stream = false;
  let estPromptTokens: number | null = null;
  if (req.method === "POST") {
    bodyText = await req.text();
    try {
      const parsed = JSON.parse(bodyText) as Record<string, unknown>;
      model = typeof parsed.model === "string" ? parsed.model : null;
      stream = parsed.stream === true;
      estPromptTokens = estimatePromptTokens(parsed);
      if (stream && url.pathname.endsWith("/chat/completions")) {
        // Ask upstream to put final token usage in the last stream chunk.
        // Anthropic-format requests (e.g. /v1/messages) reject this OpenAI-only field.
        parsed.stream_options = { ...(parsed.stream_options as object | undefined), include_usage: true };
        bodyText = JSON.stringify(parsed);
      }
    } catch {
      // Not JSON: forward as-is, unlogged model.
    }
  }
  if (localLog && bodyText !== undefined) {
    let body: unknown = bodyText;
    try { body = JSON.parse(bodyText); } catch { /* keep raw */ }
    console.log(`[conversation] request ${JSON.stringify({ reqId, ts: start, path: url.pathname, model, stream, sessionId, body })}`);
  }

  // Model discovery and other GETs carry no token usage; keep them out of logs and live feed.
  const track = req.method === "POST";
  const requestBytes = bodyText ? new TextEncoder().encode(bodyText).length : 0;
  if (track) {
    live({
      type: "started", id: reqId, sessionId, ts: start, model, keyLabel: label,
      path: url.pathname, stream, estPromptTokens, requestBytes,
    });
  }

  const logId = track ? await insertStart(env, {
    ts: start, userId, keyLabel: label, path: url.pathname, model,
    promptTokens: null, completionTokens: null, totalTokens: null,
    status: 0, latencyMs: 0, ttftMs: null, genMs: null, stream: stream ? 1 : 0, errorDetail: null,
    sessionId,
  }) : null;

  const headers = new Headers(req.headers);
  headers.delete("host");
  headers.delete("authorization");
  headers.delete("x-api-key");
  // Let the runtime negotiate/decompress upstream responses; forwarding the
  // client's Accept-Encoding disables automatic decompression in Workers.
  headers.delete("accept-encoding");
  headers.delete("connection");
  headers.delete("transfer-encoding");
  headers.set("Authorization", `Bearer ${upstreamKey}`);
  if (bodyText !== undefined) headers.delete("content-length");

  let upstream: Response;
  try {
    upstream = await fetch(`${base}${url.pathname}${url.search}`, {
      method: req.method,
      headers,
      body: bodyText !== undefined ? bodyText : undefined,
    });
  } catch (e) {
    const latencyMs = Date.now() - start;
    const errorDetail = cleanErrorDetail(502, `upstream unreachable: ${e instanceof Error ? e.message : String(e)}`);
    if (track) {
      live({
        type: "completed", id: reqId, sessionId, ts: start, model, keyLabel: label, path: url.pathname, stream,
        status: 502, promptTokens: null, completionTokens: null, totalTokens: null,
        latencyMs, ttftMs: null, genMs: null, errorDetail, requestBytes, responseBytes: 0,
      });
      ctx.waitUntil(finishLog(env, logId, {
        ts: start, userId, keyLabel: label, path: url.pathname, model,
        promptTokens: null, completionTokens: null, totalTokens: null,
        status: 502, latencyMs, ttftMs: null, genMs: null, stream: stream ? 1 : 0, errorDetail,
        sessionId,
      }));
    }
    return json({ error: { message: `upstream unreachable: ${String(e)}`, type: "api_error" } }, 502);
  }

  if (!track) return upstream;

  const isStream = stream && upstream.body && (upstream.headers.get("content-type") ?? "").includes("text/event-stream");
  const baseRow = (): Omit<LogRow, "promptTokens" | "completionTokens" | "totalTokens" | "ttftMs" | "genMs" | "latencyMs" | "errorDetail"> => ({
    ts: start, userId, keyLabel: label, path: url.pathname, model, status: upstream.status, stream: stream ? 1 : 0,
    sessionId,
  });

  if (isStream) {
    let usage: Usage | null = null;
    let anthropicIn: number | null = null;
    let anthropicOut: number | null = null;
    let reasoningExact: number | null = null;
    let ttftMs: number | null = null;
    let streamError: string | null = null;
    let chunks = 0;
    const counts: SplitChars = { think: 0, text: 0, tool: 0 };
    const toolNames: string[] = [];
    const openAiToolCalls = new Set<number>();
    let responseBytes = 0;
    const samples: { ts: number; think: number; text: number; tool: number }[] = [];
    let lastPush = 0;
    let buffer = "";
    let sawFinishReason = false;
    let sawToolCalls = false;
    let sawDoneSentinel = false;
    let loggedText = "";
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    // OpenAI-compatible clients abort the turn when an SSE stream closes
    // without a finish_reason. Upstreams occasionally end after `[DONE]` (or
    // just close) missing it, so the OpenAI chat stream is line-buffered to
    // inject a terminal chunk before `[DONE]` when that happens.
    const isOpenAiChat = url.pathname.replace(/\/$/, "").endsWith("/chat/completions");
    const handleLine = (line: string) => {
      if (!line.startsWith("data:")) return;
      try {
        const data = JSON.parse(line.slice(5).trim()) as {
          usage?: Usage; model?: string; type?: string;
          message?: { usage?: Usage; model?: string };
          choices?: {
            finish_reason?: string | null;
            delta?: {
              content?: unknown; reasoning_content?: unknown; reasoning?: unknown;
              tool_calls?: { index?: unknown; function?: { name?: unknown; arguments?: unknown } }[];
            };
          }[];
          delta?: { text?: unknown; thinking?: unknown; partial_json?: unknown };
          content_block?: { type?: string; name?: unknown };
          error?: { message?: string; type?: string };
        };
        if (data.error?.message) {
          streamError = data.error.type ? `${data.error.message} (${data.error.type})` : data.error.message;
        }
        if (data.usage) {
          usage = data.usage;
          reasoningExact = usageReasoningTokens(data.usage) ?? reasoningExact;
        }
        if (data.model) model = data.model;
        if (isOpenAiChat) {
          const choice = data.choices?.[0];
          if (choice?.finish_reason) sawFinishReason = true;
          if (choice?.delta?.tool_calls?.length) sawToolCalls = true;
        }
        // Progress signal only — exact tokens arrive in the final usage chunk.
        // Count visible text, reasoning, and tool-call arguments separately so
        // live stats can show a per-kind split.
        const d = data.choices?.[0]?.delta;
        if (d) {
          counts.text += deltaTextLength(d.content);
          counts.think += deltaTextLength(d.reasoning_content) + deltaTextLength(d.reasoning);
          for (const tc of d.tool_calls ?? []) {
            const name = tc.function?.name;
            const idx = typeof tc.index === "number" ? tc.index : 0;
            if (typeof name === "string" && name.trim() && !openAiToolCalls.has(idx)) {
              openAiToolCalls.add(idx);
              toolNames.push(name.trim().slice(0, 60));
            }
            counts.tool += deltaTextLength(tc.function?.arguments);
          }
        }
        if (data.delta) {
          counts.text += deltaTextLength(data.delta.text);
          counts.think += deltaTextLength(data.delta.thinking);
          counts.tool += deltaTextLength(data.delta.partial_json);
        }
        if (data.type === "content_block_start" && data.content_block?.type === "tool_use"
          && typeof data.content_block.name === "string" && data.content_block.name.trim()) {
          toolNames.push(data.content_block.name.trim().slice(0, 60));
        }
        // Anthropic stream: input usage arrives on message_start, output on message_delta.
        if (data.type === "message_start" && data.message?.usage) {
          anthropicIn = data.message.usage.input_tokens ?? anthropicIn;
          if (data.message.model) model = data.message.model;
        }
        if (data.type === "message_delta") {
          if (data.usage?.output_tokens != null) anthropicOut = data.usage.output_tokens;
          reasoningExact = usageReasoningTokens(data.usage) ?? reasoningExact;
        }
      } catch { /* keepalive / partial */ }
    };
    let finalized = false;
    const canSynthesizeFinish = () => isOpenAiChat && upstream.status < 400 && !streamError;
    const emitFinish = (controller: ReadableStreamDefaultController<Uint8Array>) => {
      const synthetic = {
        id: `chatcmpl-${reqId}`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: model ?? "unknown",
        choices: [{ index: 0, delta: {}, finish_reason: sawToolCalls ? "tool_calls" : "stop" }],
      };
      // Leading newline terminates any partial SSE event so the synthetic
      // chunk is never concatenated onto the previous JSON object.
      controller.enqueue(encoder.encode(`\ndata: ${JSON.stringify(synthetic)}\n\n`));
      sawFinishReason = true;
    };
    const emitLine = (line: string, controller: ReadableStreamDefaultController<Uint8Array>) => {
      if (isOpenAiChat && line.startsWith("data:") && line.slice(5).trim() === "[DONE]") {
        if (!sawDoneSentinel) {
          if (canSynthesizeFinish() && !sawFinishReason) emitFinish(controller);
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          sawDoneSentinel = true;
        }
        return;
      }
      if (line.startsWith("data:")) handleLine(line);
      controller.enqueue(encoder.encode(`${line}\n`));
    };
    const emitText = (text: string, controller: ReadableStreamDefaultController<Uint8Array>) => {
      buffer += text;
      let idx: number;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        let line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        emitLine(line, controller);
      }
    };
    const processChunk = (chunk: Uint8Array, controller: ReadableStreamDefaultController<Uint8Array>) => {
      if (ttftMs === null) ttftMs = Date.now() - start;
      chunks++;
      responseBytes += chunk.byteLength;
      const text = decoder.decode(chunk, { stream: true });
      if (localLog) loggedText += text;
      emitText(text, controller);
      const now = Date.now();
      if (now - lastPush > 250) {
        lastPush = now;
        const estThink = counts.think / 4, estText = counts.text / 4, estTool = counts.tool / 4;
        samples.push({ ts: now, think: estThink, text: estText, tool: estTool });
        while (samples.length > 1 && now - samples[0].ts > 2000) samples.shift();
        const first = samples[0];
        const elapsed = first && now > first.ts ? (now - first.ts) / 1000 : 0;
        const rate = (cur: number, base: number) => (elapsed > 0 ? Math.max(0, (cur - base) / elapsed) : 0);
        const estThinkingRate = first ? rate(estThink, first.think) : 0;
        const estTextRate = first ? rate(estText, first.text) : 0;
        const estToolRate = first ? rate(estTool, first.tool) : 0;
        live({
          type: "progress", id: reqId, sessionId, ts: start, model, keyLabel: label, path: url.pathname, stream,
          elapsedMs: now - start, ttftMs, chunks,
          chars: counts.think + counts.text + counts.tool,
          estPromptTokens, requestBytes, responseBytes,
          estThinkingTokens: estThink, estTextTokens: estText, estToolTokens: estTool,
          estOutTokens: estThink + estText + estTool,
          estThinkingRate, estTextRate, estToolRate, estRateRecent: estThinkingRate + estTextRate + estToolRate,
          toolNames,
          promptTokens: usage?.prompt_tokens ?? anthropicIn ?? usage?.input_tokens ?? null,
          completionTokens: usage?.completion_tokens ?? anthropicOut ?? usage?.output_tokens ?? null,
        });
      }
    };
    const finalize = (statusOverride?: number, errorOverride?: string | null) => {
      if (finalized) return;
      finalized = true;
      const latencyMs = Date.now() - start;
      const promptTokens = usage?.prompt_tokens ?? anthropicIn ?? usage?.input_tokens ?? estPromptTokens;
      const exactCompletion = usage?.completion_tokens ?? anthropicOut ?? usage?.output_tokens ?? null;
      const streamedChars = counts.think + counts.text + counts.tool;
      const completionTokens = exactCompletion ?? (streamedChars > 0 ? Math.round(streamedChars / 4) : null);
      const totalTokens = usage?.total_tokens ?? (promptTokens !== null && completionTokens !== null ? promptTokens + completionTokens : null);
      const split = tokenSplit(completionTokens, reasoningExact, counts, exactCompletion === null);
      const genMs = ttftMs !== null ? latencyMs - ttftMs : null;
      const status = statusOverride ?? upstream.status;
      const errorDetail = errorOverride ?? (streamError
        ? cleanErrorDetail(status, streamError)
        : status >= 400
          ? cleanErrorDetail(status, "stream ended with an error")
          : null);
      if (localLog) {
        console.log(`[conversation] response ${JSON.stringify({
          reqId, ts: start, path: url.pathname, model, status, stream: true, streamError,
          sawFinishReason, sawDoneSentinel, sawToolCalls, raw: loggedText,
        })}`);
      }
      live({
        type: "completed", id: reqId, sessionId, ts: start, model, keyLabel: label, path: url.pathname, stream,
        status, promptTokens, completionTokens, totalTokens, latencyMs, ttftMs, genMs, errorDetail,
        requestBytes, responseBytes, toolNames, ...split,
      });
      ctx.waitUntil(finishLog(env, logId, {
        ...baseRow(),
        status,
        promptTokens, completionTokens, totalTokens, latencyMs, ttftMs, genMs, errorDetail,
        ...split,
      }));
    };
    const reader = upstream.body!.getReader();
    const bodyStream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            const tail = decoder.decode();
            if (tail) {
              if (localLog) loggedText += tail;
              emitText(tail, controller);
            }
            if (buffer) {
              const line = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
              buffer = "";
              emitLine(line, controller);
            }
            if (canSynthesizeFinish() && !sawFinishReason) emitFinish(controller);
            if (canSynthesizeFinish() && !sawDoneSentinel) {
              controller.enqueue(encoder.encode("\ndata: [DONE]\n\n"));
              sawDoneSentinel = true;
            }
            finalize();
            controller.close();
            return;
          }
          if (value && value.byteLength > 0) {
            processChunk(value, controller);
          }
        } catch (e) {
          finalize(502, cleanErrorDetail(502, `upstream stream failed: ${e instanceof Error ? e.message : String(e)}`));
          controller.error(e);
        }
      },
      async cancel(reason) {
        try { await reader.cancel(reason); } catch { /* already closed */ }
        finalize(499, cleanErrorDetail(499, "client disconnected"));
      },
    });
    return new Response(bodyStream, {
      status: upstream.status,
      headers: upstream.headers,
    });
  }

  if (upstream.body) {
    const textPromise = upstream.clone().text();
    ctx.waitUntil(textPromise.then((text) => {
      let usage: Usage | undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text) as { usage?: Usage; model?: string };
        usage = (parsed as { usage?: Usage }).usage;
        const m = (parsed as { model?: string }).model;
        if (m) model = m;
      } catch { /* non-JSON upstream body */ }
      const latencyMs = Date.now() - start;
      const promptTokens = usage?.prompt_tokens ?? usage?.input_tokens ?? null;
      const completionTokens = usage?.completion_tokens ?? usage?.output_tokens ?? null;
      const totalTokens = usage?.total_tokens ?? (promptTokens !== null && completionTokens !== null ? promptTokens + completionTokens : null);
      const split = tokenSplit(completionTokens, usageReasoningTokens(usage), responseSplitChars(parsed));
      const errorDetail = upstream.status >= 400
        ? cleanErrorDetail(upstream.status, errorMessageOf(parsed, text))
        : null;
      if (localLog) {
        console.log(`[conversation] response ${JSON.stringify({
          reqId, ts: start, path: url.pathname, model, status: upstream.status, stream: false, raw: text,
        })}`);
      }
      live({
        type: "completed", id: reqId, sessionId, ts: start, model, keyLabel: label, path: url.pathname, stream,
        status: upstream.status, promptTokens, completionTokens, totalTokens,
        latencyMs, ttftMs: null, genMs: latencyMs, errorDetail,
        requestBytes, responseBytes: new TextEncoder().encode(text).length, ...split,
      });
      return finishLog(env, logId, {
        ...baseRow(),
        promptTokens, completionTokens, totalTokens,
        latencyMs, ttftMs: null, genMs: latencyMs, errorDetail,
        ...split,
      });
    }).catch(() => undefined));
  }
  return upstream;
}

async function route(req: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  if (url.pathname === "/health") return json({ ok: true });
  if (url.pathname === "/api/session" && req.method === "GET") {
    const auth = await requireUser(req, env);
    if (auth instanceof Response) return auth;
    return json({ user: auth });
  }
  if (url.pathname === "/api/live") {
    // Browsers cannot set headers on WebSocket upgrades, so the ID token rides the query string.
    const verified = await verifyFirebaseToken(url.searchParams.get("token") ?? "", env);
    if (!verified.ok) return json({ error: verified.code, message: verified.message }, verified.status);
    const account = await provisionUser(env, verified.user);
    return env.LIVE_FEED.get(env.LIVE_FEED.idFromName(`user:${account.id}`)).fetch(req);
  }
  if (url.pathname === "/api/dashboard" && req.method === "GET") return dashboard(req, env);
  if (url.pathname === "/api/settings" && req.method === "GET") return getSettings(req, env);
  if (url.pathname === "/api/settings/nvidia-key") {
    if (req.method === "POST") return putNvidiaKey(req, env);
    if (req.method === "DELETE") return deleteNvidiaKey(req, env);
  }
  if (url.pathname === "/api/models" && req.method === "GET") return listModels(req, env);
  if (url.pathname === "/api/keys" && req.method === "POST") return createKey(req, env);
  const keyMatch = url.pathname.match(/^\/api\/keys\/(\d+)$/);
  if (keyMatch && req.method === "PATCH") return patchKey(req, env, Number(keyMatch[1]));
  if (keyMatch && req.method === "DELETE") return deleteKey(req, env, Number(keyMatch[1]));
  if (url.pathname.startsWith("/v1/")) return proxy(req, env, ctx, url);
  return json({ error: "not found" }, 404);
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      const url = new URL(req.url);
      // Clients configured with a trailing-slash base URL can produce
      // "//v1/messages"; normalize so routing and upstream paths stay canonical.
      if (url.pathname.includes("//")) {
        url.pathname = url.pathname.replace(/\/{2,}/g, "/");
      }
      if (!originAllowed(req, url)) {
        return json({ error: "origin_not_allowed", message: "This origin is not allowed." }, 403);
      }
      const origin = req.headers.get("origin");
      let res: Response;
      if (req.method === "OPTIONS") {
        res = new Response(null, { headers: CORS_HEADERS });
      } else {
        res = await route(req, env, ctx, url);
      }
      if (origin && res.status !== 101) {
        const headers = new Headers(res.headers);
        headers.set("Access-Control-Allow-Origin", origin);
        headers.set("Vary", "Origin");
        res = new Response(res.body, { status: res.status, statusText: res.statusText, headers });
      }
      return res;
    } catch (e) {
      console.error("request failed", e);
      return json({ error: "internal server error" }, 500);
    }
  },
};
