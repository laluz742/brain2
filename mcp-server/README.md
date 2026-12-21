# `brain²` MCP & Remote-GPT Server

Mit [`index.mjs`](./index.mjs) können sowohl **lokale KI-Agenten** (Claude Desktop, Cursor, Antigravity, Codex via `stdio` MCP) als auch dein **privates ChatGPT Custom GPT (inkl. iPhone-App via HTTPS)** dein Obsidian Second Brain direkt lesen, dich briefen und neue Erkenntnisse + Aufgaben sauber ablegen.

- **Null externe Abhängigkeiten:** Reines Node.js 18+ (kein `npm install` nötig).
- **Sicher by Design:** Überschreibt niemals bestehende Notizen; im Remote-Modus ist ein Bearer-Token (mind. 16 Zeichen) Pflicht.

---

## 1. Remote-GPT für ChatGPT (iPhone & Web) — z. B. auf deinem Raspberry Pi 4

### Schritt 0: Direkter Obsidian Sync auf dem Raspi (ohne GUI, läuft auch auf 32-Bit `armv7l`)
Obsidian bietet den offiziellen, schlanken CLI-Client **`obsidian-headless`** (~35 MB RAM, volle E2E-Verschlüsselung, kein laufender PC nötig):

```bash
npm install -g obsidian-headless
ob login
ob sync-list-remote
mkdir -p ~/obsidian-vault && cd ~/obsidian-vault
ob sync-setup --vault "DEIN_VAULT_NAME" --device-name "raspi"
ob sync --continuous
```
*(Am besten anschließend als `systemd`-Service laufen lassen — alle Änderungen aus ChatGPT landen dann in Sekunden per Obsidian Sync auf iPhone, iPad & PC.)*

### Schritt A: Server starten (auf Raspberry Pi 4 oder PC)
Erzeuge dir einmalig einen zufälligen geheimen Token:
```bash
openssl rand -hex 24
```

Starte den Server im `--http`-Modus (lauscht sicher nur auf `127.0.0.1:8787`):
```bash
node mcp-server/index.mjs \
  --http \
  --port 8787 \
  --token "DEIN_GEHEIMER_TOKEN" \
  --vault "/home/DEIN_USER/obsidian-vault"
```
*(Falls dein Brain-Ordner nicht `_brain` heißt, hänge `--brain-folder "zz_brain"` an.)*

### Schritt B: Kostenlose feste HTTPS-URL (ohne Router-Portforwarding)
- **Empfohlen auf dem Raspi 4 — Tailscale Funnel (0 €, feste HTTPS-URL ohne eigene Domain):**
  ```bash
  tailscale funnel 8787
  ```
  → Ergibt eine feste URL wie `https://raspi.<dein-tailnet>.ts.net`.
- **Alternative zum schnellen 2-Minuten-Test — Cloudflare Quick Tunnel (0 €, ohne Account):**
  ```bash
  cloudflared tunnel --url http://127.0.0.1:8787
  ```
  → Ergibt sofort eine temporäre `https://....trycloudflare.com`-URL.

### Schritt C: Privates Custom GPT in ChatGPT anlegen
1. In ChatGPT (Web): **Explore GPTs → Create → Configure** (Sichtbarkeit: **Only me**).
2. **Instructions (System-Prompt):**
   > Du bist mein persönlicher `brain²` Second-Brain-Assistent.
   > Rufe zu Beginn eines Gesprächs oder vor dem Speichern immer zuerst `getBrainRules` auf, damit du meine Ordnerstruktur (Arbeit unter `ZWP/`, Sport unter `_wkt/`, `precise/`, Privat) und meine Aufgaben-Syntax exakt einhältst.
   > Wenn ich nach meinem Tag oder offenen Aufgaben frage, nutze `getBrainBriefing`.
   > Wenn ich etwas recherchiere oder diktiere und speichern möchte, suche zuerst kurz mit `searchBrain` nach passenden bestehenden Notizen für `[[Verknüpfungen]]` und speichere dann mit `captureNote`.
3. **Actions → Create new action:**
   - **Authentication:** `API Key` → Auth Type: **`Bearer`** → deinen geheimen Token eintragen.
   - **Schema:** Inhalt aus [`openapi-gpt.json`](./openapi-gpt.json) einfügen und oben unter `servers[0].url` deine HTTPS-URL eintragen.
4. Speichern → dein Custom GPT ist **sofort in der ChatGPT-App auf dem iPhone** verfügbar!

---

## 2. Lokaler MCP-Server (Claude Desktop / Cursor / Antigravity)

```json
{
  "mcpServers": {
    "brain2": {
      "command": "node",
      "args": [
        "/PFAD/ZU/brain2/mcp-server/index.mjs",
        "--vault",
        "/PFAD/ZU/DEINEM/OBSIDIAN-VAULT"
      ]
    }
  }
}
```

## Verfügbare Werkzeuge
- `brain2_rules` / `GET /api/rules` — Liest `_brain/AGENT_RULES.md`.
- `brain2_briefing` / `GET /api/briefing` — Liest `_Today.md` / `Heute.md` & Wochen-Synthese.
- `brain2_search` / `GET /api/search` — Durchsucht Notizen, Zusammenfassungen, Entitäten & `#Tags`.
- `brain2_capture` / `POST /api/capture` — Legt eine neue strukturierte Markdown-Notiz inkl. Frontmatter, `[[Links]]` und Aufgaben an.
- `brain2_complete_task` / `POST /api/complete-task` — Hakt eine offene Aufgabe (`- [ ]` → `- [x]`) sicher ab.
