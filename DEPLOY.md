# Hosting Crediff RCP for the team

The hosted version needs a login, keeps AI keys on the server, and runs behind HTTPS.
The local version (`Start-RcpWebTool.bat`) is unchanged.

## Option A: Free Hosting on Vercel (Users bring their own free API key)
1. Push this `RcpWebTool` folder to GitHub.
2. Import the repository at https://vercel.com (**Framework Preset: Other**).
3. Click **Deploy** — **no environment variables are required** when each user enters their own Gemini / OpenAI / Claude / OpenRouter API key in **AI Detect → Built-in AI**. Keys are saved per site in that browser, so users must enter them separately on the hosted site and any local copy. Requests go directly from the browser to the AI service when possible, so Vercel's 60 s / 4.5 MB function limits do not apply.
4. **For AI apps (Claude, ChatGPT, Cursor, VS Code) on the live site:** in the Vercel project open **Storage → Create / Connect → Upstash (Redis)** (free plan) and connect it to this project, then redeploy. This adds `KV_REST_API_URL` / `KV_REST_API_TOKEN`, which the connector relay uses. Without it the relay uses per-instance memory and will not work reliably across Vercel requests.
5. *(Optional)* To restrict access with a login screen or supply a shared team API key, add `RCP_USERS`, `RCP_SESSION_SECRET`, `RCP_PUBLIC_ORIGIN`, and `GEMINI_API_KEY` in Vercel Environment Variables.

## Option B: Self-Hosting with Docker (any Linux server)
1. Copy this folder to the server.
2. `cp .env.example .env` and fill it in:
   - `RCP_DOMAIN` / `RCP_PUBLIC_ORIGIN` - your address, e.g. `rcp.crediff.in`
   - `RCP_SESSION_SECRET` - random 32+ characters
   - `RCP_USERS` - run `node make-user.js alice`, paste the result (separate users with `;`)
   - at least one AI key (Gemini is the cheapest/fastest for plans)
3. `docker compose up -d --build`
4. Open `https://<your domain>` and sign in.

## What is protected
- Sign-in required for everything except the login page; passwords are stored as scrypt hashes, sessions are signed, HttpOnly, SameSite=Strict and Secure over HTTPS.
- Login brute force is limited (8 failures / 15 min per address); AI calls are limited per user (`RCP_AI_RATE` per 10 min).
- Server (team) AI keys never reach the browser. The server only talks to the official OpenAI, Anthropic, Google and OpenRouter endpoints. Users' own keys stay in their browser and go directly to the provider (allowed in the Content-Security-Policy `connect-src`).
- Local-PC features are switched off: desktop-app launcher, Ollama/LM Studio, local MCP bridge, shutdown. Remote AI apps use the hosted HTTPS `/mcp/<link-id>` connector and its page relay; keep the RCP browser tab open with the plan loaded.
- Strict Content-Security-Policy, HSTS, no third-party scripts (PDF.js is bundled in `vendor/`), container runs as non-root with a read-only filesystem.
- Sign-ins and AI calls are written to the container log (`docker compose logs rcp`), without passwords or drawings.

## Things to know
- Plans are processed in the browser. Only when someone clicks AI Detect is the plan image sent to the AI provider you configured, so check that is allowed for client drawings.
- Sessions live in the signed cookie, so restarting the server does not log people out; to force everyone out, change `RCP_SESSION_SECRET`.
- Remove a user by deleting their entry from `RCP_USERS` and restarting (`docker compose up -d`).
