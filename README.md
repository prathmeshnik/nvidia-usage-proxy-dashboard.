![NVIDIA Usage — API proxy and live dashboard](assets/github-banner.png)

# NVIDIA API Usage Proxy + Dashboard

A drop-in OpenAI-compatible proxy and live dashboard for the NVIDIA API. Track tokens, thinking/text/tool split, speed, latency, and every request in real time.

**Live:** [nvidia.madebynik.in](https://nvidia.madebynik.in)

## What's inside

- `worker/` — Cloudflare Worker proxy, D1 usage logging, dashboard API, live Durable Object feed
- `web/` — Next.js dashboard
- `docs/` — setup and usage documentation

## Quick start

1. Create the D1 database and apply migrations.
2. Set Worker secrets and deploy the proxy.
3. Build and deploy the dashboard.

Full setup, client configuration (OpenCode, Claude Code), key management, and operational notes live in **[docs/setup.md](docs/setup.md)**.

## Good to know

- Request and response bodies are never stored — only token counts, model, timing, status, and key label.
- Dashboard access uses Google or email/password sign-in via Firebase; each verified account gets its own workspace automatically.
- Proxy keys are managed from the Settings page and Worker secrets; request and response bodies are never stored.
- After initial setup, `./deploy.sh` applies migrations and deploys the Worker and dashboard.
