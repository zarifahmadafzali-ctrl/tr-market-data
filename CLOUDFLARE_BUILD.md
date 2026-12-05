# Cloudflare Workers Builds settings

This repository is **primarily Python (GitHub Actions engine)** plus a **JavaScript Worker** in `worker/`.

If the build log shows `pip install -r requirements.txt` and then:

```text
Could not detect a directory containing static files
```

the dashboard is misconfigured (Python install + wrong deploy). Fix:

## Required dashboard settings

| Field | Value |
|-------|--------|
| **Project type** | Worker (not Pages / static site) |
| **Root directory** | *(empty — repository root)* |
| **Build command** | *(empty)* |
| **Deploy command** | `npx wrangler deploy --config wrangler.toml` |
| **Install command** | `npm install` (optional; or leave empty and use `npx`) |

Do **not** set build/install to `pip install -r requirements.txt`.

## After a successful deploy

Telegram **Get data** should show inline buttons: US30, XAUUSD, … then year → month → day.

Webhook URL should remain:

`https://tr-market-data.<subdomain>.workers.dev/telegram`
