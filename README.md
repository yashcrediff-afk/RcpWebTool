# Crediff RCP Web Tool

Standalone browser tool to take a raw architectural **PDF or Image** and output a **marked-up RCP Image (PNG) or PDF** using the exact ruleset from `CrediffCommands.RCP`.

## How to Run
1. Double-click **`Start-RcpWebTool.bat`** (starts a local server at `http://127.0.0.1:4173` and opens your browser), **or**
2. Run `node server.js` inside `RcpWebTool` and open `http://127.0.0.1:4173`.

*(For PNG/JPG images, you can also open `index.html` directly; using `Start-RcpWebTool.bat` ensures `PDF.js` workers work smoothly for PDFs.)*

## Workflow
1. **Upload PDF / Image** (or click **Load Sample Plan** to test immediately).
2. **Calibrate Scale (2-Click):** Click two points of a known dimension (e.g., `900` mm door or scale bar) and enter the distance in mm.
3. **Detect or Draw Rooms:**
   - Click **AI Detect**. Under **Built-in AI**, pick a service (Google Gemini has a free key) and paste its key for this site. Local and hosted sites have separate browser storage, so enter the key separately on each. **Test API access** checks both the key/model list and a short generation request; provider usage may incur a small charge. Then click **Analyze Plan & Place RCP**. Requests go directly from the browser to the provider when possible, with this site's proxy as a fallback. Retired models, busy services and unsupported settings are handled automatically, and errors are shown in plain words.
   - Under **External AI Apps** (local tool), connect Claude Desktop, Cursor, VS Code, Windsurf or Antigravity with one click. Then ask the app *"Place the RCP on the plan open in Crediff RCP"*; it reads the plan, traces the rooms, places the RCP here and can save the PDF. ChatGPT web can use the live connector described below, or copy & paste when using the local app.
   - Alternatively, draw rooms manually with **Draw Room** / **Poly Room** and **Bed**.
4. **Generate RCP & Optional AI Improve Room:**
   - Places `Lights` → `Diffusers` → `Sprinklers` → `Detectors` using all 19 room types, lumen lux targets, coverage radii, and 9 clearance rules.
   - Select any room and click **AI Improve Room** to ask your connected AI to refine its coordinates (automatically checked against all wall & clearance rules before applying).
5. **Adjust & Export:** Drag or add/delete symbols if needed, then click **Export PNG** or **Export PDF**.
6. **Custom Rules:** Use **Import CSV** / **Export CSV** (100% compatible with `RcpRulesFile.cs`).


## Let an AI app place the RCP directly (Crediff RCP connector)
1. Claude Desktop: double-click **`Crediff-RCP.mcpb`** (or click **AI Detect > External AI Apps > Connect**) and click **Install** in Claude.
   Cursor, VS Code, Windsurf, Antigravity: click **Connect** next to the app in **External AI Apps**, then restart the app. Any other MCP app: copy the settings shown there.
   It uses Claude's built-in Node and needs no config editing or restart.
2. Ask the app: *"Place the RCP on the plan open in Crediff RCP"* or *"Place the RCP on C:\\Plans\\Level10.pdf and save the PDF"*.
   Tools: `rcp_open_plan`, `rcp_get_plan`, `rcp_place_rooms`, `rcp_get_status`, `rcp_export` (saves PDF/PNG next to the plan), `rcp_clear`.

Claude starts the tool if needed, opens it in your browser, traces the rooms and places every element with the Crediff rules.
**External AI Apps** shows *Connected* next to each app while it is using the connector.
After changing the code, run `node build-extension.js` and reinstall the new `Crediff-RCP.mcpb`.

## AI apps on the live website (no copy & paste)
On the hosted site, **AI Detect > External AI Apps** gives each browser a personal connector link (`https://<site>/mcp/<id>`):
- **Claude** (web, desktop, phone): *Add to Claude* copies the link and opens Settings > Connectors > Add custom connector.
- **ChatGPT**: *Add to ChatGPT* copies the link and opens Settings > Apps & Connectors (Developer mode > Create, No authentication).
- **Cursor / VS Code**: one click installs it.
Then keep the Crediff RCP tab open with the plan (it can be in the background) and ask: *"Place the RCP on the plan open in Crediff RCP"*.
The page answers through the site's relay. On Vercel add **Upstash Redis** once (Storage tab) so the relay works across instances; without it the relay falls back to memory.

### Security
- The server listens on 127.0.0.1 only and rejects requests from other websites (Host/Origin/Sec-Fetch-Site checks, JSON-only writes).
- Only `index.html`, `styles.css` and `js/*.js` are served. AI proxy calls are limited to localhost and the official OpenAI, Anthropic, Google and OpenRouter hosts.
- The live connector link is the credential (random, and HMAC-signed when `RCP_SESSION_SECRET` is set). Relay data expires after 24 h.
- `rcp_open_plan` only reads .pdf/.png/.jpg/.jpeg files (max 40 MB) at the path you give the AI connector.
- API keys you type in the tool stay in your browser (localStorage) and are only sent to the AI provider you chose, directly from the browser (the server proxy is only a fallback).
- ChatGPT MCP sends plan images to OpenAI when the connector reads the plan. The runtime key is entered only into the local setup script and is not saved by this tool.

## Hosting for the whole team
See **DEPLOY.md** (login, server-side AI keys, HTTPS with Docker).
