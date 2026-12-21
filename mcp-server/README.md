# `brain2-mcp` — Lokaler MCP-Server für dein Brain2 Second Brain

Mit `brain2-mcp` kann jeder MCP-fähige KI-Agent (**Claude Desktop**, **Cursor**, **Antigravity**, **Codex** usw.) dein Obsidian Second Brain direkt lesen, dich briefen und neue Erkenntnisse + Aufgaben aus Chat-Verläufen sauber in `Inbox/` ablegen — **auch wenn Obsidian gerade nicht geöffnet ist**.

Sobald Obsidian offen ist, synchronisiert **Obsidian Sync** die neuen Dateien automatisch auf Laptop, Bürorechner, iPad & iPhone, und **Brain2** sortiert & verknüpft sie im 3D-Graphen.

## Voraussetzungen
- Node.js 18+ (keine weiteren Pakete / kein `npm install` nötig!)
- Dein lokaler Obsidian-Vault-Pfad (z. B. `/Users/du/Documents/ObsidianVault` oder `C:\Users\du\Documents\ObsidianVault`)

## Einrichten (z. B. Claude Desktop / Cursor / Antigravity)

Trage den Server einfach in deine MCP-Konfiguration ein:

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

## Verfügbare Werkzeuge für deine Agenten
- `brain2_rules` — Liest `_brain/AGENT_RULES.md` (aktive Cluster, Projekte, häufige `#Tags` & Brain2-Syntax).
- `brain2_briefing` — Liest `_brain/Heute.md`, Prioritäten und `_brain/Synthese.md`.
- `brain2_search` — Durchsucht Notizen, Zusammenfassungen, Entitäten und `#Tags`.
- `brain2_capture` — Legt eine strukturierte neue Markdown-Notiz inkl. Frontmatter, `[[Verknüpfungen]]` und Aufgaben in `Inbox/YYYY-MM-DD Titel.md` an (überschreibt nie bestehende Notizen).
- `brain2_complete_task` — Hakt eine konkrete offene Aufgabe (`- [ ]` → `- [x]`) sicher ab.
