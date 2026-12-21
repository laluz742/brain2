import { App, PluginSettingTab, Setting } from "obsidian";
import type Brain2Plugin from "./main";
import { ProviderKind } from "./types";

export class Brain2SettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: Brain2Plugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "brain²" });
    containerEl.createEl("p", {
      text: "Deine Notizen bleiben unangetastet. brain² liest still mit und pflegt ausschließlich den _brain-Ordner.",
    });

    new Setting(containerEl)
      .setName("KI-Anbieter")
      .setDesc(
        "Gemini verarbeitet Text, Handschrift/Excalidraw, Fotos, Audio und Embeddings mit einem einzigen API-Key. Alternativ OpenAI (ChatGPT) oder Offline-Testmodus."
      )
      .addDropdown((dd) =>
        dd
          .addOption("gemini", "Gemini (empfohlen – multimodal + Audio)")
          .addOption("openai", "OpenAI / ChatGPT")
          .addOption("local", "Lokal / Offline-Modus (ohne API-Key)")
          .setValue(this.plugin.data.settings.provider)
          .onChange(async (value) => {
            this.plugin.data.settings.provider = value as ProviderKind;
            await this.plugin.saveBrainData();
            this.display();
          })
      );

    if (this.plugin.data.settings.provider === "gemini") {
      new Setting(containerEl)
        .setName("Gemini API-Key")
        .setDesc("Von Google AI Studio (aistudio.google.com).")
        .addText((text) => {
          text.inputEl.type = "password";
          text
            .setPlaceholder("AIza…")
            .setValue(this.plugin.data.settings.geminiApiKey)
            .onChange(async (value) => {
              this.plugin.data.settings.geminiApiKey = value.trim();
              await this.plugin.saveBrainData();
            });
        });

      new Setting(containerEl)
        .setName("Gemini Modell")
        .addText((text) =>
          text
            .setValue(this.plugin.data.settings.geminiModel)
            .onChange(async (value) => {
              this.plugin.data.settings.geminiModel = value.trim() || "gemini-3.5-flash-lite";
              await this.plugin.saveBrainData();
            })
        );
    }

    if (this.plugin.data.settings.provider === "openai") {
      new Setting(containerEl)
        .setName("OpenAI API-Key")
        .setDesc("Dein ChatGPT / OpenAI API-Key.")
        .addText((text) => {
          text.inputEl.type = "password";
          text
            .setPlaceholder("sk-…")
            .setValue(this.plugin.data.settings.openaiApiKey)
            .onChange(async (value) => {
              this.plugin.data.settings.openaiApiKey = value.trim();
              await this.plugin.saveBrainData();
            });
        });

      new Setting(containerEl)
        .setName("OpenAI Modell")
        .addText((text) =>
          text
            .setValue(this.plugin.data.settings.openaiModel)
            .onChange(async (value) => {
              this.plugin.data.settings.openaiModel = value.trim() || "gpt-4o-mini";
              await this.plugin.saveBrainData();
            })
        );
    }

    new Setting(containerEl)
      .setName("Automatisch auf diesem Gerät verarbeiten")
      .setDesc(
        "Gilt nur für dieses Gerät (nicht gesynct), damit iPhone/iPad/Laptop sich beim Sync nicht in die Quere kommen. Startet erst nach kurzer Schreibpause."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.isAutoProcessEnabledOnThisDevice())
          .onChange(async (value) => {
            this.plugin.setAutoProcessOnThisDevice(value);
          })
      );

    new Setting(containerEl)
      .setName("Schreibpause (Sekunden)")
      .setDesc("Wartezeit nach der letzten Änderung, bevor Brain2 still mitliest.")
      .addSlider((slider) =>
        slider
          .setLimits(5, 120, 5)
          .setValue(this.plugin.data.settings.quietDelaySeconds)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.data.settings.quietDelaySeconds = value;
            await this.plugin.saveBrainData();
          })
      );

    new Setting(containerEl)
      .setName("Projekt-Tags (ohne Präfix)")
      .setDesc(
        "Kommagetrennte Tag-Namen, die ohne Präfix automatisch als Projekt erkannt werden (z. B. Vevin, ZWP, Operon → #Vevin reicht überall in Notiz oder Aufgabe)."
      )
      .addText((text) =>
        text
          .setPlaceholder("Vevin, ZWP, Operon")
          .setValue((this.plugin.data.settings.projectTags ?? []).join(", "))
          .onChange(async (value) => {
            this.plugin.data.settings.projectTags = value
              .split(",")
              .map((s) => s.replace(/^#/, "").trim())
              .filter(Boolean);
            await this.plugin.saveBrainData();
          })
      );

    new Setting(containerEl)
      .setName("Mein Name / Kürzel (für Meeting-Protokolle)")
      .setDesc(
        "Kommagetrennt (z. B. Max, M. Mustermann). Aufgaben in Copilot-/Meeting-Protokollen mit anderem Namen wie „(Kilian)“ landen automatisch unter „Warten auf“ statt in deiner eigenen Tagesliste."
      )
      .addText((text) =>
        text
          .setPlaceholder("z. B. Vorname, Kürzel")
          .setValue(this.plugin.data.settings.myName ?? "")
          .onChange(async (value) => {
            this.plugin.data.settings.myName = value.trim();
            await this.plugin.saveBrainData();
          })
      );

    new Setting(containerEl)
      .setName("Berufs-Ordner (kühle Farben & technische Formen)")
      .setDesc(
        "Kommagetrennte Hauptordner für Beruf/Arbeit (Standard: ZWP, precise). Alles andere außerhalb von _brain wird automatisch als Privat (warme Farben & runde Formen) dargestellt."
      )
      .addText((text) =>
        text
          .setPlaceholder("ZWP, precise")
          .setValue((this.plugin.data.settings.workFolders ?? ["ZWP", "precise"]).join(", "))
          .onChange(async (value) => {
            const parsed = value
              .split(",")
              .map((s) => s.replace(/^\/+|\/+$/g, "").trim())
              .filter(Boolean);
            this.plugin.data.settings.workFolders = parsed.length > 0 ? parsed : ["ZWP", "precise"];
            await this.plugin.saveBrainData();
          })
      );

    new Setting(containerEl)
      .setName("Brain-Ordner (Systemdateien)")
      .setDesc(
        "Ordner für Fokus.md, Aufgaben.md, Cluster & AGENT_RULES.md (Standard: _brain). Tipp: Mit „zz_brain“ oder „Ω_brain“ rutscht der Ordner in Obsidian ganz nach unten unter ZWP. (_Today.md liegt immer ganz oben im Hauptordner.)"
      )
      .addText((text) =>
        text
          .setPlaceholder("zz_brain")
          .setValue(this.plugin.data.settings.brainFolder || "_brain")
          .onChange(async (value) => {
            this.plugin.data.settings.brainFolder =
              value.replace(/^\/+|\/+$/g, "").trim() || "_brain";
            await this.plugin.saveBrainData();
          })
      );

    new Setting(containerEl)
      .setName("Inbox-Ordner")
      .setDesc(
        "Eingangsordner, in den du (oder dein Dot) schnelle Notizen, Fotos & Ideen wirfst (Standard: @inbox)."
      )
      .addText((text) =>
        text
          .setPlaceholder("@inbox")
          .setValue(this.plugin.data.settings.inboxFolder || "@inbox")
          .onChange(async (value) => {
            this.plugin.data.settings.inboxFolder =
              value.replace(/^\/+|\/+$/g, "").trim() || "@inbox";
            await this.plugin.saveBrainData();
          })
      );

    new Setting(containerEl)
      .setName("Anhänge-Ordner (Attachments)")
      .setDesc(
        "Ordner für Bilder, PDFs & Excalidraw-Anhänge (leer = automatisch aus Obsidian-Einstellungen, sonst z. B. Attachments). Anhänge erben die Domäne (Arbeit/Privat) der Notiz, die sie einbettet – lose Anhänge landen nicht mehr fälschlich in Privat."
      )
      .addText((text) =>
        text
          .setPlaceholder(this.plugin.getEffectiveAttachmentsFolder() || "Attachments")
          .setValue(this.plugin.data.settings.attachmentsFolder || "")
          .onChange(async (value) => {
            this.plugin.data.settings.attachmentsFolder = value
              .replace(/\\/g, "/")
              .replace(/^(\.\/|\/)+|\/+$/g, "")
              .trim();
            await this.plugin.saveBrainData();
          })
      );

    new Setting(containerEl)
      .setName("Inbox automatisch einsortieren")
      .setDesc(
        "Sortiert Dateien ausschließlich aus deinem Inbox-Ordner dynamisch in passende bestehende Ordner deines Vaults. Bei Unsicherheit bleibt die Datei sicher in der Inbox; neue Ordner werden nie eigenmächtig erfunden."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.data.settings.autoSortInbox !== false)
          .onChange(async (value) => {
            this.plugin.data.settings.autoSortInbox = value;
            await this.plugin.saveBrainData();
          })
      );

    new Setting(containerEl)
      .setName("Ansicht & Verbindung")
      .setDesc("Öffnet den 3D-Graph direkt (falls deine linke Obsidian-Leiste ausgeblendet ist) oder prüft deinen API-Key.")
      .addButton((btn) =>
        btn
          .setButtonText("3D Graph öffnen")
          .setCta()
          .onClick(async () => {
            await this.plugin.activate3DGraphView();
          })
      )
      .addButton((btn) =>
        btn
          .setButtonText("API-Key testen")
          .onClick(async () => {
            await this.plugin.testProviderConnection();
          })
      );

    new Setting(containerEl)
      .setName("Aktualisieren / Neu aufbauen")
      .setDesc(
        "„Jetzt verarbeiten“ liest nur neue/geänderte Notizen. „Alles neu aufbauen“ leert den Cache und baut alle Cluster & Namen komplett neu (z. B. nach Wechsel auf Gemini/OpenAI)."
      )
      .addButton((btn) =>
        btn
          .setButtonText("Jetzt verarbeiten")
          .onClick(async () => {
            await this.plugin.runSync(true);
          })
      )
      .addButton((btn) =>
        btn
          .setButtonText("Alles neu aufbauen")
          .onClick(async () => {
            await this.plugin.runFullRebuild(true);
          })
      );
  }
}
