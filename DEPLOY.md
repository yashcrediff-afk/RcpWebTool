# Hosting Crediff RCP for the team

The hosted version needs a login, keeps AI keys on the server, and runs behind HTTPS.
The local version (`Start-RcpWebTool.bat`) is unchanged.

## Option A: Free Hosting on Vercel
1. Push this `RcpWebTool` folder to GitHub.
2. Import the repository at https://vercel.com (**Framework Preset: Other**).
3. Add Environment Variables in Vercel Project Settings:
   - `RCP_MODE` = `hosted`
   - `RCP_PUBLIC_ORIGIN` = `https://<your-project>.vercel.app` (no trailing slash)
   - `RCP_SESSION_SECRET` = random 32+ characters
   - `RCP_USERS` = output from `node make-user.js admin`
   - `GEMINI_API_KEY` (or `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `OPENROUTER_API_KEY`)
4. Deploy. `vercel.json` + `api/index.js` handle login, CSP, and `/api/ai/proxy` automatically (`maxDuration: 60s`).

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
- AI keys never reach the browser. The server only talks to the official OpenAI, Anthropic, Google and OpenRouter endpoints.
- Local-PC features are switched off: desktop-app launcher, Ollama/LM Studio, MCP bridge, shutdown.
- The hosted site does not expose a remote MCP endpoint; ChatGPT Web cannot use the local MCP bridge without a tunnel.
- Strict Content-Security-Policy, HSTS, no third-party scripts (PDF.js is bundled in `vendor/`), container runs as non-root with a read-only filesystem.
- Sign-ins and AI calls are written to the container log (`docker compose logs rcp`), without passwords or drawings.

## Things to know
- Plans are processed in the browser. Only when someone clicks AI Detect is the plan image sent to the AI provider you configured, so check that is allowed for client drawings.
- Sessions live in the signed cookie, so restarting the server does not log people out; to force everyone out, change `RCP_SESSION_SECRET`.
- Remove a user by deleting their entry from `RCP_USERS` and restarting (`docker compose up -d`).
