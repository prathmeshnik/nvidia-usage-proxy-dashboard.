export interface Summary {
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  reasoning_tokens: number;
  tool_tokens: number;
  avg_latency_ms: number;
  avg_ttft_ms: number;
  avg_tps: number;
  errors: number;
  missing_usage: number;
}

export interface DayPoint {
  ts: number;
  requests: number;
  tokens: number;
  in_tokens?: number;
  out_tokens?: number;
}

export interface BreakdownRow {
  model?: string;
  key_label?: string;
  requests: number;
  tokens: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  reasoning_tokens?: number;
  tool_tokens?: number;
  errors?: number;
  avg_ttft_ms?: number;
  avg_tps?: number;
  last_ts?: number;
}

export interface LogRow {
  ts: number;
  key_label: string;
  path: string;
  model: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  status: number;
  latency_ms: number;
  ttft_ms: number | null;
  gen_ms: number | null;
  stream: number;
  error_detail: string | null;
  reasoning_tokens: number | null;
  text_tokens: number | null;
  tool_tokens: number | null;
  split_estimated: number;
  session_id?: string | null;
}

export interface DashboardData {
  rangeDays: number;
  rangeKey?: string;
  bucketMs?: number;
  summary: Summary;
  timeseries: DayPoint[];
  byModel: BreakdownRow[];
  byKey: BreakdownRow[];
  recent: LogRow[];
}

export const API_URL = (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8787").replace(/\/$/, "");

export type KeyKind = "proxy";

export interface ApiKeyMeta {
  id: number;
  kind: KeyKind;
  label: string;
  keyPrefix: string;
  key: string | null;
  enabled: boolean;
  createdAt: number;
  requests: number;
  tokens: number;
  lastUsedAt: number | null;
}

export type NvidiaKeySource = "dashboard" | "env" | "none";

export interface SettingsData {
  keys: ApiKeyMeta[];
  env: {
    nvidiaKeyConfigured: boolean;
    nvidiaKeySource: NvidiaKeySource;
    proxyKeyLabels: string[];
  };
}

async function authed(token: string, path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${API_URL}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
}

async function apiError(res: Response, label: string): Promise<Error> {
  const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
  if (res.status === 401) return new Error("unauthorized");
  return new Error(body.message ?? body.error ?? `${label} returned ${res.status}`);
}

export async function fetchSettings(token: string): Promise<SettingsData> {
  const res = await authed(token, "/api/settings");
  if (!res.ok) throw await apiError(res, "settings API");
  return res.json() as Promise<SettingsData>;
}

export async function createKey(token: string, kind: KeyKind, label: string): Promise<string> {
  const res = await authed(token, "/api/keys", { method: "POST", body: JSON.stringify({ kind, label }) });
  const body = (await res.json().catch(() => ({}))) as { key?: string; error?: string };
  if (!res.ok || !body.key) throw new Error(body.error ?? `create key failed (${res.status})`);
  return body.key;
}

export async function setKeyEnabled(token: string, id: number, enabled: boolean): Promise<void> {
  const res = await authed(token, `/api/keys/${id}`, { method: "PATCH", body: JSON.stringify({ enabled }) });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `update failed (${res.status})`);
  }
}

export async function deleteKey(token: string, id: number): Promise<void> {
  const res = await authed(token, `/api/keys/${id}`, { method: "DELETE" });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `delete failed (${res.status})`);
  }
}

export async function saveNvidiaKey(token: string, key: string): Promise<void> {
  const res = await authed(token, "/api/settings/nvidia-key", { method: "POST", body: JSON.stringify({ key }) });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `save key failed (${res.status})`);
  }
}

export async function clearNvidiaKey(token: string): Promise<void> {
  const res = await authed(token, "/api/settings/nvidia-key", { method: "DELETE" });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `remove key failed (${res.status})`);
  }
}

export async function fetchModels(token: string): Promise<string[]> {
  const res = await authed(token, "/api/models");
  if (!res.ok) throw await apiError(res, "models API");
  const body = (await res.json()) as { models?: string[] };
  return body.models ?? [];
}

export async function fetchDashboard(
  token: string,
  range: string,
  fromMs?: number,
  toMs?: number,
): Promise<DashboardData> {
  const params = new URLSearchParams();
  params.set("tzOffset", String(-new Date().getTimezoneOffset()));
  if (range === "custom" && fromMs !== undefined && toMs !== undefined) {
    params.set("from", String(fromMs));
    params.set("to", String(toMs));
  } else {
    params.set("range", range);
  }
  const res = await fetch(`${API_URL}/api/dashboard?${params.toString()}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
  });
  if (!res.ok) throw await apiError(res, "dashboard API");
  return res.json() as Promise<DashboardData>;
}
