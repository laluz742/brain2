# `brain²` – Komplette Installations- & Einrichtungsanleitung

Diese Anleitung beschreibt das komplette Setup aller Komponenten von **`brain²`**:

1. **Obsidian-Plugin (`brain²`)** für Desktop, iPad & iPhone
2. **Raspberry Pi 4 (24/7-Server)** mit direktem Obsidian Sync (`obsidian-headless`), MCP-Server & Tailscale Funnel
3. **ChatGPT & OpenAI Dot** über Remote-MCP (Streamable HTTP) sowie lokales `stdio`-MCP
4. **Alexa / Alexa+ Custom Skill („Hauswichtel“)** mit Stimmprofil-Rechten & Einkaufszettel

---

## Architektur im Überblick

```text
Obsidian (PC / iPad / iPhone)  ◄── Obsidian Sync ──►  Raspberry Pi 4 (~/obsidian-vault)
        │                                                    │
   brain² Plugin                                  brain2-remote.service (:8787)
  (3D-Graph, Heute,                                 ├── /mcp/<TOKEN>  ◄── ChatGPT & OpenAI Dot
   Aufgaben, @inbox)                                ├── /alexa        ◄── Alexa+ („Hauswichtel“)
                                                    └── /health       ◄── Tailscale Funnel (HTTPS)
```

---

## 1. Obsidian-Plugin (`brain²`) installieren

Die Verteilung erfolgt über **Obsidian BRAT** (GitHub-Releases, funktioniert auf Desktop, iPad & iPhone):

1. In Obsidian unter **Einstellungen → Community-Plugins → Durchsuchen** das Plugin **BRAT** installieren und aktivieren.
2. In den **BRAT-Einstellungen** auf **Add Beta plugin** klicken und das Repository eintragen:
   ```text
   laluz742/brain2
   ```
3. **`brain²`** unter **Community-Plugins** aktivieren.
4. **Wichtigste Einstellungen in `brain²`:**
   - **KI-Anbieter & API-Key:** Gemini oder OpenAI API-Key hinterlegen.
   - **Brain-Ordner:** z. B. `Ω_brain` oder `_brain` (enthält `Fokus.md`, `Heute.md`, `Aufgaben.md`, `Synthese_*.md`, `AGENT_RULES.md`, `Cluster/`, `Alexa_Rechte.md`).
   - **Berufs-Ordner:** kommagetrennt, Standard `ZWP, precise` (`ZWP/` erscheint unter **Arbeit**; `precise/` und alles andere außerhalb des Brain-Ordners unter **Privat**).
   - **Inbox-Ordner:** z. B. `@inbox` (optional mit **Inbox automatisch einsortieren** – verschiebt Dateien dynamisch in bestehende Ordner, erfindet nie neue Ordner).
   - **Anhänge-Ordner (Attachments):** leer lassen = liest automatisch den in Obsidian konfigurierten Anhangs-Ordner (Fallback `Attachments`). Anhänge erben automatisch die Domäne (**Arbeit** / **Privat**) der Notiz, die sie einbettet; lose Anhänge bleiben neutral.
5. Über das `brain²`-Icon in der linken Leiste die Ansicht öffnen und einmal auf **Aktualisieren** klicken.

> **Updates einspielen:** In BRAT auf **Check for updates** klicken und Obsidian kurz neu laden (bzw. das Plugin einmal aus- und einschalten). Ein normales **Aktualisieren** reicht fast immer; **Alles neu aufbauen** (mit 5-Sekunden-Schutz) ist nur bei komplettem Neu-Indexieren nötig.

---

## 2. Raspberry Pi 4 (24/7-Server) einrichten

Läuft stabil auch auf **32-Bit Raspberry Pi OS (`armv7l`)**.

### 2.1 Isoliertes Node.js 22 via `nvm` installieren

> **Wichtig:** Wenn auf dem Pi bereits Dienste wie Node-RED oder serielle Skripte auf dem System-Node (`/usr/bin/node`) laufen, das System-Node **nicht** anfassen! Mit `nvm` läuft Node 22 komplett isoliert daneben.

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
source ~/.bashrc
nvm install 22
nvm use 22
which node   # z. B. /home/<USER>/.nvm/versions/node/v22.24.0/bin/node
```

Merke dir den exakten Pfad aus `which node` (im Folgenden `<NODE22_BIN>`) und das zugehörige `bin`-Verzeichnis (`<NVM_BIN_DIR>`).

### 2.2 Direkter Obsidian Sync mit `obsidian-headless`

Kein laufender PC nötig – `obsidian-headless` synct deinen Vault direkt mit E2E-Verschlüsselung (~35 MB RAM):

```bash
npm install -g obsidian-headless
ob login
ob sync-list-remote
mkdir -p ~/obsidian-vault && cd ~/obsidian-vault
ob sync-setup --vault "DEIN_VAULT_NAME" --device-name "raspi"
ob sync   # Einmaliger Initial-Sync
```

Als dauerhaften `systemd`-Service einrichten (`/etc/systemd/system/obsidian-sync.service`):

```ini
[Unit]
Description=Obsidian Headless Continuous Sync
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=DEIN_RASPI_USER
WorkingDirectory=/home/DEIN_RASPI_USER/obsidian-vault
Environment="PATH=/home/DEIN_RASPI_USER/.nvm/versions/node/v22.24.0/bin:/usr/local/bin:/usr/bin:/bin"
ExecStart=/home/DEIN_RASPI_USER/.nvm/versions/node/v22.24.0/bin/ob sync --continuous
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
```

Aktivieren & starten:
```bash
sudo systemctl daemon-reload
sudo systemctl enable --now obsidian-sync
```

### 2.3 `brain²` MCP- & Alexa-Server installieren

Der Server in `mcp-server/index.mjs` hat **null externe npm-Abhängigkeiten**:

```bash
cd ~
git clone https://github.com/laluz742/brain2.git
```

Einmalig einen geheimen Zugriffstoken erzeugen (mind. 16 Zeichen):
```bash
openssl rand -hex 24
```

`systemd`-Service anlegen (`/etc/systemd/system/brain2-remote.service`):

```ini
[Unit]
Description=brain2 Remote MCP & Alexa Server
After=network-online.target obsidian-sync.service

[Service]
Type=simple
User=DEIN_RASPI_USER
WorkingDirectory=/home/DEIN_RASPI_USER/brain2
Environment="OPENAI_API_KEY=sk-DEIN_OPENAI_KEY"
ExecStart=/home/DEIN_RASPI_USER/.nvm/versions/node/v22.24.0/bin/node /home/DEIN_RASPI_USER/brain2/mcp-server/index.mjs --http --port 8787 --token "DEIN_GEHEIMER_TOKEN" --vault "/home/DEIN_RASPI_USER/obsidian-vault"
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

> **Hinweise:**
> - Der Brain-Ordner (`Ω_brain` / `_brain`) und Inbox-Ordner (`@inbox`) werden automatisch aus `.obsidian/plugins/brain2/data.json` bzw. anhand der Vault-Struktur erkannt (optional überschreibbar mit `--brain-folder` / `--inbox-folder`).
> - `OPENAI_API_KEY` wird nur benötigt, wenn für freie Alexa-Fragen `.obsidian/plugins/brain2/data.json` nicht auf den Raspi mitgesynct wird oder dort kein OpenAI-Key steht.

Aktivieren & prüfen:
```bash
sudo systemctl daemon-reload
sudo systemctl enable --now brain2-remote
curl http://127.0.0.1:8787/health
```

### 2.4 Kostenlose feste HTTPS-URL via Tailscale Funnel

Kein Router-Portforwarding, keine eigene Domain, automatisches Let's-Encrypt-Zertifikat:

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
```

1. In der [Tailscale Admin Console](https://login.tailscale.com/admin/dns) **MagicDNS** und **HTTPS Certificates** aktivieren (und in den Access Controls Funnel erlauben, falls noch nicht aktiv).
2. Auf dem Raspi den Funnel dauerhaft auf Port `8787` aktivieren:
   ```bash
   sudo tailscale funnel --bg 8787
   tailscale funnel status
   ```
3. Deine feste HTTPS-URL lautet nun z. B.:
   ```text
   https://<raspi-name>.<dein-tailnet>.ts.net
   ```
4. Von außen testen:
   ```bash
   curl https://<TAILSCALE-URL>/health
   ```
   Erwartete Antwort: `{"ok":true,...}`.

### 2.5 Updates auf dem Raspi einspielen

```bash
cd ~/brain2 && git pull && sudo systemctl restart brain2-remote
```

---

## 3. ChatGPT & OpenAI Dot verbinden (Remote MCP)

### 3.1 Streamable HTTP MCP in ChatGPT (gilt automatisch auch für OpenAI Dot)

1. In ChatGPT (Web): **Einstellungen / Plugins → `+` → Add custom MCP server** (Name z. B. `brain2`).
2. **Server URL (Capability-URL inkl. Token):**
   ```text
   https://<TAILSCALE-URL>/mcp/<DEIN_GEHEIMER_TOKEN>
   ```
3. **Authentication:** **No authentication** (der geheime Token steckt bereits sicher im Pfad).
4. Speichern → die **9 `brain²`-Werkzeuge** stehen sofort in ChatGPT und in deinem Dot bereit:
   - `brain2_briefing` – Tagesbriefing (`_Today.md` / `Heute.md`) & Wochen-Synthesen (Arbeit / Privat)
   - `brain2_search` – Index-First-Turbosuche (~1 ms) inkl. Graph-Nachbarn, offenen Aufgaben & Ordner-Listing
   - `brain2_read_note` – Liest eine komplette Notiz
   - `brain2_capture` – Legt neue Notizen sauber in `@inbox/` (oder Zielordner) ab
   - `brain2_append_note` – Ergänzt bestehende Notizen (z. B. `Privat/Einkaufszettel.md` oder Watchlist)
   - `brain2_edit_note` – Gezieltes Ändern/Ersetzen innerhalb bestehender Notizen (z. B. Trainingsplan)
   - `brain2_complete_task` – Hakt offene Aufgaben (`- [ ]` → `- [x]`) ab
   - `brain2_move_note` – Verschiebt/benennt Notizen sauber um
   - `brain2_trash_note` – Verschiebt Notizen sicher nach `.trash/`

### 3.2 Empfohlene Anweisung für OpenAI Dot

```text
Du hast Zugriff auf mein Obsidian Second Brain über das Plugin `brain2`.
- Für Tagesüberblick & Aufgaben: nutze zuerst `brain2_briefing`.
- Zum Suchen & Erinnern: nutze zuerst `brain2_search` und lies relevante Treffer bei Bedarf mit `brain2_read_note`.
- Neue Notizen, Gedanken & Ideen: lege sie mit `brain2_capture` einfach in meine Inbox (`@inbox/`) – `brain²` sortiert sie automatisch in den passenden Ordner.
- Feste Listen: mein fester Einkaufszettel liegt unter `Privat/Einkaufszettel.md` (mit `brain2_append_note` ergänzen, mit `brain2_complete_task` abhaken).
- Änderungen an bestehenden Notizen (z. B. Trainingsplan): nutze `brain2_edit_note`.
```

### 3.3 Alternative: Lokales `stdio`-MCP (Claude Desktop / Cursor / Antigravity)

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

---

## 4. Alexa / Alexa+ Custom Skill („Hauswichtel“)

Privater Custom Skill in deiner eigenen Alexa Developer Console – ohne AWS Lambda, direkt über deinen Raspi-Funnel (`POST /alexa`).

### 4.1 Skill in der Alexa Developer Console anlegen

1. In der [Alexa Developer Console](https://developer.amazon.com/alexa/console/ask) mit **demselben Amazon-Konto** wie deine Echo-Geräte anmelden.
2. **Create Skill:**
   - Name: `Hauswichtel`
   - Primary locale: **German (DE)**
   - Experience: **Other → Custom**
   - Hosting: **Provision your own**
   - Template: **Start from Scratch**
3. **Endpoint** (linke Seitenleiste → **Build → Endpoint**):
   - **HTTPS** auswählen
   - **Default Region:** `https://<TAILSCALE-URL>/alexa`
   - **SSL certificate type:** *„My development endpoint is a sub-domain of a domain that has a wildcard certificate from a certificate authority“*
   - **Save Endpoints**
4. **Stimmprofile aktivieren** (**Build → Tools → Permissions**):
   - **Skill Personalization** aktivieren (damit Alexa die `personId` der sprechenden Person mitschickt).
5. **Sprachmodell importieren** (**Build → Interaction Model → JSON Editor**):
   - Kompletten Inhalt aus [`mcp-server/alexa-interaction-model.json`](../mcp-server/alexa-interaction-model.json) einfügen.
   - Falls Amazon beim Ändern einen 2-Wort-Invocation-Name verlangt, z. B. `hauswichtel bot` eintragen und in der Alexa-App eine Routine anlegen (siehe 4.3).
   - **Save Model** → **Build Model** (abwarten bis der grüne Haken erscheint).
6. **Für eigene Echo-Geräte freischalten** (Tab **Test**):
   - Oben links **Skill testing is enabled in: Development** auswählen.

### 4.2 Stimmprofile & Zugriffsrechte einrichten

Die Rechte liegen direkt als Markdown-Notiz in deinem Brain-Ordner: **`<brainFolder>/Alexa_Rechte.md`** (z. B. `Ω_brain/Alexa_Rechte.md`).

1. Am Echo sagen:
   > *„Alexa, öffne Hauswichtel“* → *„Wer bin ich?“*
2. Der Server notiert die erkannte Stimm-ID automatisch ganz unten unter **`## Zuletzt gesehene Stimm-IDs`** in `Alexa_Rechte.md`.
3. ID einfach oben hinter `- Owner:` (bzw. für Familienmitglieder hinter `- Familie:`) kopieren:

```markdown
## Stimmen
- Owner: amzn1.ask.person.DEINE_ID
- Familie:

## Rechte
- einkaufszettel: jeder
- watchlist: familie
- rezepte: familie
- notizen: familie
- suche: owner
- briefing: owner
- arbeit: owner
```

- **Einkaufszettel (`Privat/Einkaufszettel.md`):** Wird beim ersten Eintrag automatisch angelegt. Abgehakte Einträge (`- [x]`) räumt der Raspi-Server automatisch **jede Nacht um 03:00 Uhr** auf.
- **Typische Sprachbefehle:**
  - *„Wir brauchen Hafermilch, Eier und Butter“* / *„Streiche Milch vom Einkaufszettel“* / *„Was steht auf dem Einkaufszettel?“*
  - *„Packe die Zutaten für Carbonara auf die Einkaufsliste“*
  - *„Notiere …“* / *„Merk dir …“* (landet in `@inbox/`)
  - *„Mein Briefing“* / *„Was steht heute an?“*
  - *„Meine Urlaubsideen für Sommer“* / *„Welche Rezepte habe ich mit Lachs?“* / *„Was habe ich zu … aufgeschrieben?“*

### 4.3 Tipp: Kurze Alltags-Routinen (ohne Skill-Aufruf)

In der **Alexa-App → Mehr → Routinen → `+`**:
- **Direktstart ohne „öffne“:** Wenn Stimme `Hauswichtel` → Aktion **Skills → Deine Skills → Hauswichtel**.
- **Morgenbriefing:** Wenn Stimme `mein Briefing` → Aktion **Benutzerdefiniert**: `frag hauswichtel nach meinem briefing`.

---

## 5. `brain²` Health-Modul (SyncFit v1 / Health Auto Export v2 & FIT-Integration)

Das Health-Modul ist **standardmäßig deaktiviert** (Feature-Flag aus). Alle kanonischen Daten liegen als versionierte `.md`-Container mit strikt validiertem JSON-Block unter `Privat/Health/Daten/` (funktionieren mit Standard-Obsidian-Sync ohne „Alle anderen Dateitypen“). SQLite (`node:sqlite`, eingebaut in Node 22) läuft ausschließlich als jederzeit rekonstruierbarer lokaler Cache außerhalb des Vaults (`~/.local/share/brain2/health-cache.sqlite`).

### 5.1 Getrennte Tokens & Feature-Flag auf dem Raspberry Pi

Erzeuge **zwei getrennte** zufällige Tokens (getrennt vom allgemeinen `BRAIN2_API_TOKEN`!):

```bash
openssl rand -hex 24   # -> BRAIN2_HEALTH_INGEST_TOKEN (nur Schreibrecht für iOS-Export)
openssl rand -hex 24   # -> BRAIN2_HEALTH_MCP_TOKEN    (nur für FIT-Projekt /mcp-health)
```

In `/etc/systemd/system/brain2-remote.service` unter `[Service]` ergänzen (**erst nach bestandenen Tests aktivieren**):

```ini
Environment="BRAIN2_HEALTH_ENABLED=1"
Environment="BRAIN2_HEALTH_INGEST_TOKEN=DEIN_INGEST_TOKEN"
Environment="BRAIN2_HEALTH_MCP_TOKEN=DEIN_HEALTH_MCP_TOKEN"
Environment="BRAIN2_HEALTH_TIMEZONE=Europe/Berlin"
```

Danach neu laden:
```bash
sudo systemctl daemon-reload && sudo systemctl restart brain2-remote
```

> **Zugriffstrennung (strikt erzwungen):**
> - **Header-only Auth:** Alle Health-Endpunkte akzeptieren Tokens ausschließlich per `Authorization: Bearer <TOKEN>` (oder `X-Health-Token` für iOS-REST); Tokens in URL-Pfad oder Query werden mit `403` abgelehnt.
> - **`BRAIN2_HEALTH_INGEST_TOKEN`:** nur `POST`/`PUT /health/v1/ingest` und `GET /health/v1/status` (auf `/mcp-health` gesperrt).
> - **`BRAIN2_HEALTH_MCP_TOKEN`:** nur `/mcp-health` (7 FIT-Tools) und `GET /health/v1/status` (auf `/health/v1/ingest` gesperrt).
> - **Allgemeines `BRAIN2_API_TOKEN` (`/mcp`, privater Chat):** auf allen `/health/v1/*`- und `/mcp-health`-Routen gesperrt; `Privat/Health/` ist aus Suche, Lesen, Schreiben, Graph & Embeddings ausgeschlossen; `<!-- brain2-health:start/end -->`-Blöcke in `@me/_wkt/` werden beim Lesen redaktiert und vor Überschreiben geschützt. Bei aktivem Feature-Flag steht im privaten Chat ausschließlich das eng begrenzte Schreib-Tool `brain2_complete_workout` (ohne Rohdatenzugriff) bereit.
> - **Gemeinsam genutzte Alexa-Geräte (`/alexa`):** erhalten **keinerlei** Health-Zugriff.

### 5.2 iOS-Export einrichten (SyncFit JSON v1 oder Health Auto Export v2)

Beide Formate werden auf demselben Endpunkt automatisch erkannt:

- **Endpunkt:** `https://<TAILSCALE-URL>/health/v1/ingest`
- **Methode:** `POST` (SyncFit unterstützt auch `PUT`)
- **Authentifizierung:** `Authorization: Bearer <BRAIN2_HEALTH_INGEST_TOKEN>`
- **Format:**
  - **SyncFit (empfohlen, nativ):** Format **JSON (Schema v1)** – `{"schemaVersion": 1, "samples": [...]}`
  - **Health Auto Export:** REST API, **JSON v2** (getrennte Automationen für Metrics und Workouts)
- **Nur freigegebene MVP-Kategorien auswählen:** `body_mass` (Gewicht), `body_fat_percentage`, `sleep_analysis`, `resting_heart_rate`, `heart_rate_variability_sdnn` (ggf. RMSSD getrennt), `step_count`, `workout` (**keine** GPS-Routen, kein EKG, keine Medikation, keine hochfrequente `heart_rate`-Reihe).

### 5.3 FIT-Projekt verbinden (`/mcp-health`)

Im FIT-Chat/Projekt den separaten MCP-Endpunkt hinterlegen:
- **URL:** `https://<TAILSCALE-URL>/mcp-health`
- **Authentifizierung:** Bearer-Token im `Authorization`-Header (`BRAIN2_HEALTH_MCP_TOKEN`)
- **Verfügbare Tools:** `brain2_health_status`, `brain2_health_summary`, `brain2_health_recovery`, `brain2_health_workouts`, `brain2_health_fit_context`, `brain2_health_complete_workout`, `brain2_health_link_workout`.

### 5.4 Pflicht-Verifikation vor Produktivfreigabe (Synthetischer Live-Test & H12-Zweitgeräte-Restore)

1. **Synthetischen Test-Import gegen den Live-Endpunkt senden** (noch **ohne** echte SyncFit-Daten):
   ```bash
   curl -X POST "https://<TAILSCALE-URL>/health/v1/ingest" \
     -H "Authorization: Bearer DEIN_INGEST_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"schemaVersion":1,"samples":[{"id":"synth-live-001","metric":"step_count","start":"2026-12-30T00:00:00+01:00","end":"2026-12-30T23:59:59+01:00","value":6500,"unit":"count","source":"Synthetic Watch","aggregation":"day"}]}'
   ```
   Erwartete Antwort: HTTP `200`, `"status": "ok"`, `"analysisStatus": "projected"`, keine Rohwerte im Response.
2. **Obsidian Sync auf zweitem Gerät prüfen (H12):**
   - Prüfen, dass `Privat/Health/Daten/2026-12-30.md`, `Privat/Health/Auswertungen/2026-12-30 Health.md` und `Privat/Health/Dashboard.md` automatisch auf dem zweiten autorisierten Gerät ankommen.
3. **Cache-Wiederherstellung ohne Raspberry Pi testen (H12):**
   - Auf dem zweiten Gerät (oder in einem isolierten Verzeichnis ohne die Pi-SQLite-Datei) den Cache ausschließlich aus den synchronisierten `.md`-Containern neu aufbauen:
     ```bash
     node -e 'import("./mcp-server/health/cache.mjs").then(({ HealthCache }) => { const c = new HealthCache("/tmp/h12-restore.sqlite"); console.log(c.rebuildFromVault("/PFAD/ZUM/ZWEITGERAET-VAULT")); console.log(c.getTechnicalStatus("/PFAD/ZUM/ZWEITGERAET-VAULT")); c.close(); })'
     ```
   - Erwartung: `errors: []`, `cacheInSync: true`, identische Anzahl Tage/Metriken wie auf dem Pi.
4. Synthetische Testdatei `Privat/Health/Daten/2026-12-30.md` entfernen, Cache auf dem Pi einmal neu aufbauen und **erst danach** SyncFit mit den ausgewählten realen Kategorien aktivieren.

---

## 6. Kurz-Checkliste bei Problemen

| Symptom | Ursache & schnelle Lösung |
|---|---|
| `brain²` zeigt nach BRAT-Update noch alte Version | Obsidian einmal neu laden oder Plugin kurz aus- und einschalten. |
| Alexa erkennt neuen Skill-Namen nicht | **Save Model** *und* **Build Model** bis zum grünen Haken abwarten; im Tab **Test** kurz *Development → Off → Development* umschalten. |
| Alexa sagt *„brauche einen OpenAI-Key“* | `Environment="OPENAI_API_KEY=sk-..."` in `/etc/systemd/system/brain2-remote.service` ergänzen, danach `sudo systemctl daemon-reload && sudo systemctl restart brain2-remote`. |
| `/health/v1/ingest` liefert `404` | Feature-Flag `BRAIN2_HEALTH_ENABLED=1` ist bewusst standardmäßig aus – in `brain2-remote.service` aktivieren und neu starten. |
| `/health/v1/ingest` oder `/mcp-health` liefert `403` | Prüfen, dass der passende Token (Ingest vs. Health-MCP) per `Authorization: Bearer …`-Header und **nicht** in der URL übergeben wird. |
| ChatGPT / Alexa erreicht Raspi nicht | Auf dem Raspi prüfen: `sudo systemctl status brain2-remote obsidian-sync`, `tailscale funnel status` und Live-Logs mit `journalctl -u brain2-remote -f`. |

