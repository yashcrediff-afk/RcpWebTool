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
   - Click **AI Detect** to open **AI Detect & Place**. In the hosted website, choose an AI provider and enter its API key once if the site administrator has not configured one. Click **Analyze Plan & Place RCP**; the plan is sent directly to that provider and the result is placed without copying the plan, prompt, or reply. The key is saved in this browser and sent only to that provider. A ChatGPT subscription does not include OpenAI API access.
   - The hosted website uses direct provider integration only; it does not offer a paste-the-AI-reply workflow. It cannot use your logged-in ChatGPT / Claude website or control desktop apps. To use desktop apps and Claude MCP automatically, run the local tool described below.
   - In the local tool, **Desktop AI Apps** is the default AI tab. Choose **Open & Place RCP** for Claude with Crediff MCP, or **Send Plan & Prompt** for a vision chat app; paste that app's JSON answer into **Apply AI reply**. Ollama / LM Studio are selected under **Use AI in RCP**.
   - Alternatively, draw rooms manually with **Room Rect** / **Room Poly** and **Add Bed**.
4. **Generate RCP & Optional AI Improve Room:**
   - Places `Lights` → `Diffusers` → `Sprinklers` → `Detectors` using all 19 room types, lumen lux targets, coverage radii, and 9 clearance rules.
   - Select any room and click **AI Improve Room** to ask your connected AI to refine its coordinates (automatically checked against all wall & clearance rules before applying).
5. **Adjust & Export:** Drag or add/delete symbols if needed, then click **Export PNG** or **Export PDF**.
6. **Custom Rules:** Use **Import CSV** / **Export CSV** (100% compatible with `RcpRulesFile.cs`).


## Let Claude place the RCP directly (Claude Desktop extension)
1. Double-click **`Crediff-RCP.mcpb`** (or click **AI Detect > Claude Desktop > Install in Claude Desktop**) and click **Install** in Claude.
   It uses Claude's built-in Node and needs no config editing or restart.
2. Ask Claude: *"Place the RCP on the plan open in Crediff RCP"* or *"Place the RCP on C:\\Plans\\Level10.pdf"*.

Claude starts the tool if needed, opens it in your browser, traces the rooms and places every element with the Crediff rules.
The Claude Desktop tab in the tool shows a green tick while Claude is connected.
After changing the code, run `node build-extension.js` and reinstall the new `Crediff-RCP.mcpb`.

### Security
- The server listens on 127.0.0.1 only and rejects requests from other websites (Host/Origin/Sec-Fetch-Site checks, JSON-only writes).
- Only `index.html`, `styles.css` and `js/*.js` are served. AI proxy calls are limited to localhost and the official OpenAI, Anthropic, Google and OpenRouter hosts.
- `rcp_open_plan` only reads .pdf/.png/.jpg/.jpeg files (max 40 MB) at the path you give the AI connector.
- API keys you type are saved in your browser (localStorage) and sent directly to the AI provider you chose.
- ChatGPT MCP sends plan images to OpenAI when the connector reads the plan. The runtime key is entered only into the local setup script and is not saved by this tool.

## Hosting for the whole team
See **DEPLOY.md** (login, server-side AI keys, HTTPS with Docker).
