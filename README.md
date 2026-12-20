# Brain2

Ein ruhiges, selbstsortierendes Second Brain als **Obsidian-Plugin** für **Desktop, iPad und iPhone** (`isDesktopOnly: false`).

## Prinzip

1. **Du wirfst alles hinein** – Markdown-Notizen, Excalidraw-Skizzen mit dem Apple Pencil, Fotos/Screenshots und Sprachnotizen. Kein Taggen, kein Vorsortieren.
2. **Deine Notizen bleiben unangetastet** – Brain2 liest nach einer kurzen Schreibpause still mit und erzeugt keine Sync-Konflikte.
3. **Alles entsteht automatisch in `_brain/`**:
   - `_brain/Karte.canvas` – räumliche Themen-Cluster; Aktuelles und bald Fälliges ragt hervor, Ruhendes sinkt ab.
   - `_brain/Fokus.md` – ruhige Übersicht aller Aufgaben nach Dringlichkeit und aktiver Cluster.
   - `_brain/Cluster/<Name>.md` – kompakte Themenseiten inkl. erkanntem Text aus Handschrift, Skizzen, Fotos und Sprachnotizen (sofort durchsuchbar).

## Einrichtung

### 1. Bauen
```bash
npm install
npm run build
```
Danach `manifest.json`, `main.js` und `styles.css` in `<DeinVault>/.obsidian/plugins/brain2/` kopieren und das Plugin in Obsidian aktivieren (synchronisiert über Obsidian Sync auf alle Geräte).

### 2. KI-Anbieter wählen (Einstellungen → Brain2)
- **Gemini (empfohlen):** Ein einziger API-Key für Text, Handschrift/Excalidraw-PNGs, Fotos, Sprachnotizen (Audio nativ) **und** deutsche Embeddings.
- **OpenAI / ChatGPT:** Nutzt `gpt-4o-mini` + `text-embedding-3-small`.
- **Lokal / Offline-Modus:** Funktioniert sofort ohne API-Key zum Ausprobieren.

### 3. Apple Pencil / Excalidraw (iPad)
In den **Excalidraw-Einstellungen** → *Auto-export Settings* → **Auto-export PNG** aktivieren. Brain2 erkennt das zugehörige `.excalidraw.png` automatisch, liest Handschrift & Skizze aus und lässt das Original unangetastet.

### 4. Optionale manuelle Korrektur (nie nötig)
Wenn du eine Notiz fest einem bestimmten Cluster zuordnen willst, genügt eine Zeile im Frontmatter:
```yaml
---
brain_cluster: Projekt Atlas
---
```
Gezielte `[[Links]]` zwischen Notizen werden im Graphen automatisch stärker gewichtet als rein inhaltliche Verbindungen.
