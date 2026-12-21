import { parseMarkdownTasks } from "./tasks";
import {
  BrainSettings,
  ExtractionResult,
  HttpClient,
  NoteKind,
} from "./types";

export interface ExtractInput {
  path: string;
  kind: NoteKind;
  referenceDateIso: string; // YYYY-MM-DD anchored to file mtime/ctime
  myName?: string; // user's own name/aliases to distinguish own vs. delegated tasks
  markdownText?: string;
  binaryBase64?: string;
  mimeType?: string;
}

export interface AIProvider {
  readonly name: string;
  extract(input: ExtractInput): Promise<ExtractionResult>;
  embed(text: string): Promise<number[]>;
  nameCluster(noteSummaries: string[]): Promise<{ name: string; summary: string }>;
  synthesizePeriod(recentEntries: string[], referenceDateIso: string): Promise<string>;
}

function buildExtractionPrompt(input: ExtractInput): string {
  const ownerHint = input.myName?.trim()
    ? `Der Nutzer dieses Second Brain heißt: ${input.myName.trim()}.`
    : "Falls bei einer Aufgabe eine bestimmte andere Person verantwortlich genannt ist (z. B. '(Kilian)', '@Max', 'Verantwortlich: Anna'), ist es eine delegierte Aufgabe.";
  return [
    "Du bist der stille Extraktions-Motor eines persönlichen deutschen Second Brain (Beruf UND alle privaten Lebensbereiche wie Familie, Sport, Hobbys, Ziele).",
    `Heutiges Referenzdatum dieser Notiz: ${input.referenceDateIso}.`,
    `Dateipfad: ${input.path} (Typ: ${input.kind}).`,
    ownerHint,
    "",
    "Aufgabe:",
    "- Analysiere den gesamten Inhalt (Text, Handschrift, Skizze, Foto/Screenshot oder Sprachnotiz).",
    "- Bei Handschrift: erkenne den Text vollständig in transcriptOrOcr.",
    "- Bei Skizzen/Diagrammen/Fotos: beschreibe Inhalt und Struktur prägnant in transcriptOrOcr.",
    "- Bei Sprachnotizen: erstelle ein sauberes Transkript in transcriptOrOcr.",
    "- Extrahiere alle Aufgaben (inkl. Markdown-Checkboxes - [ ] / - [x] und Folgeaufgaben aus Meeting-Transkripten) und löse relative Termine (z. B. 'nächsten Dienstag', 'Donnerstag, 7. Januar 2027') relativ zum Referenzdatum als YYYY-MM-DD auf.",
    "- WICHTIG bei Meeting-/Copilot-Transkripten: Wenn eine Aufgabe an jemand anderen gerichtet ist (z. B. '(Kilian)' am Ende, '@Anna', 'Kilian versendet ...'), setze `assignee: \"Kilian\"` und `waiting: true`. Wenn sie für den Nutzer selbst oder ohne fremde Person ist, setze `assignee: null` und `waiting: false`.",
    "- Extrahiere zentrale Entitäten (Personen, Projekte, Lebensbereiche, Themenbegriffe, max. 8).",
    "",
    "Antworte AUSSCHLIESSLICH mit gültigem JSON in diesem Format:",
    "{",
    '  "title": "Kurzer, klarer Titel (max. 6 Wörter)",',
    '  "summary": "1-2 knappe Sätze auf Deutsch.",',
    '  "transcriptOrOcr": "Erkannter Text / Beschreibung / Transkript oder null bei reinem Text",',
    '  "entities": ["Begriff 1", "Person 1"],',
    '  "tasks": [{ "text": "Aufgabe", "dueDate": "YYYY-MM-DD oder null", "done": false, "priority": "high|medium|low", "tags": ["thema"], "project": "Projektname oder null", "assignee": "Name oder null", "waiting": false }]',
    "}",
  ].join("\n");
}

function safeParseJson<T>(raw: string): T {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  return JSON.parse(candidate) as T;
}

function normalizeExtraction(raw: Partial<ExtractionResult>, fallbackPath: string): ExtractionResult {
  const fallbackTitle = fallbackPath
    .split("/")
    .pop()
    ?.replace(/\.excalidraw\.md$|\.md$|\.[^.]+$/i, "") || "Notiz";

  return {
    title: typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : fallbackTitle,
    summary: typeof raw.summary === "string" ? raw.summary.trim() : "",
    transcriptOrOcr:
      typeof raw.transcriptOrOcr === "string" && raw.transcriptOrOcr.trim()
        ? raw.transcriptOrOcr.trim()
        : null,
    entities: Array.isArray(raw.entities)
      ? raw.entities.filter((e): e is string => typeof e === "string" && e.trim().length > 0).slice(0, 10)
      : [],
    tasks: Array.isArray(raw.tasks)
      ? raw.tasks
          .filter((t) => Boolean(t && typeof t.text === "string" && t.text.trim()))
          .map((t) => {
            const assignee =
              typeof t.assignee === "string" && t.assignee.trim()
                ? t.assignee.trim()
                : null;
            return {
              text: t.text.trim(),
              dueDate:
                typeof t.dueDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(t.dueDate.trim())
                  ? t.dueDate.trim()
                  : null,
              done: Boolean(t.done),
              priority:
                t.priority === "high" || t.priority === "low" || t.priority === "medium"
                  ? t.priority
                  : "medium",
              tags: Array.isArray(t.tags)
                ? t.tags
                    .filter((tag): tag is string => typeof tag === "string" && tag.trim().length > 0)
                    .map((tag) => tag.replace(/^#/, "").trim())
                : [],
              project:
                typeof t.project === "string" && t.project.trim()
                  ? t.project.trim()
                  : null,
              assignee,
              waiting: Boolean(t.waiting || assignee),
            };
          })
      : [],
  };
}

/**
 * Gemini Provider:
 * Ein einziger API-Key für Text, Handschrift/Excalidraw-PNG, Fotos, Audio UND Embeddings.
 */
export class GeminiProvider implements AIProvider {
  readonly name = "gemini";

  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly embeddingModel: string,
    private readonly http: HttpClient
  ) {}

  async extract(input: ExtractInput): Promise<ExtractionResult> {
    const parts: Array<Record<string, unknown>> = [{ text: buildExtractionPrompt(input) }];

    if (input.markdownText && input.markdownText.trim()) {
      parts.push({ text: `\n--- NOTIZINHALT ---\n${input.markdownText.slice(0, 24000)}` });
    }
    if (input.binaryBase64 && input.mimeType) {
      parts.push({
        inline_data: {
          mime_type: input.mimeType,
          data: input.binaryBase64,
        },
      });
    }

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      this.model
    )}:generateContent?key=${encodeURIComponent(this.apiKey)}`;

    const res = await this.http({
      url,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: "application/json",
        },
      }),
    });

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Gemini extract failed (${res.status}): ${res.text.slice(0, 200)}`);
    }

    const data = res.json as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text ?? "{}";
    return normalizeExtraction(safeParseJson<Partial<ExtractionResult>>(text), input.path);
  }

  async embed(text: string): Promise<number[]> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      this.embeddingModel
    )}:embedContent?key=${encodeURIComponent(this.apiKey)}`;

    const res = await this.http({
      url,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: `models/${this.embeddingModel}`,
        content: { parts: [{ text: text.slice(0, 8000) }] },
      }),
    });

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Gemini embed failed (${res.status}): ${res.text.slice(0, 200)}`);
    }

    const data = res.json as { embedding?: { values?: number[] } };
    return data.embedding?.values ?? [];
  }

  async nameCluster(noteSummaries: string[]): Promise<{ name: string; summary: string }> {
    const prompt = [
      "Benenne diesen Themen-Cluster für ein persönliches deutsches Second Brain.",
      "Antworte ausschließlich als JSON: {\"name\": \"2-4 Wörter\", \"summary\": \"1 kurzer Satz\"}.",
      "",
      "Notizen im Cluster:",
      ...noteSummaries.slice(0, 12).map((s) => `- ${s}`),
    ].join("\n");

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      this.model
    )}:generateContent?key=${encodeURIComponent(this.apiKey)}`;

    const res = await this.http({
      url,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: "application/json",
        },
      }),
    });

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Gemini nameCluster failed (${res.status})`);
    }

    const data = res.json as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text ?? "{}";
    const parsed = safeParseJson<{ name?: string; summary?: string }>(text);
    return {
      name: parsed.name?.trim() || "Thema",
      summary: parsed.summary?.trim() || "",
    };
  }

  async synthesizePeriod(recentEntries: string[], referenceDateIso: string): Promise<string> {
    const prompt = buildSynthesisPrompt(recentEntries, referenceDateIso);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      this.model
    )}:generateContent?key=${encodeURIComponent(this.apiKey)}`;

    const res = await this.http({
      url,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.3 },
      }),
    });

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Gemini synthesizePeriod failed (${res.status})`);
    }
    const data = res.json as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    return data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || "";
  }
}

function buildSynthesisPrompt(recentEntries: string[], referenceDateIso: string): string {
  return [
    `Du bist der ruhige, scharfsinnige Denkpartner eines persönlichen deutschen Second Brain (Datum: ${referenceDateIso}).`,
    "Analysiere die folgenden aktuellen Notizen und Aufgaben der letzten 14 Tage und erstelle eine knappe, glasklare Markdown-Synthese:",
    "",
    "Struktur (kurz, konkret, ohne Floskeln):",
    "## Wiederkehrende Themen & Schwerpunkte",
    "- 3–5 prägnante Punkte, was dich gerade wirklich beschäftigt.",
    "## Unerwartete Zusammenhänge zwischen Projekten",
    "- Wo berühren sich unterschiedliche Projekte/Gedanken?",
    "## Offene Fragen & Entscheidungen",
    "- Welche offenen Fäden oder Entscheidungen verdienen deine Aufmerksamkeit?",
    "",
    "Aktuelle Einträge:",
    ...recentEntries.slice(0, 35).map((e) => `- ${e}`),
  ].join("\n");
}

/**
 * OpenAI (ChatGPT) Provider:
 * Nutzt Chat Completions (Text + Vision für Bilder/Excalidraw-PNG) und text-embedding-3-small.
 */
export class OpenAIProvider implements AIProvider {
  readonly name = "openai";

  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly embeddingModel: string,
    private readonly http: HttpClient
  ) {}

  async extract(input: ExtractInput): Promise<ExtractionResult> {
    const content: Array<Record<string, unknown>> = [
      { type: "text", text: buildExtractionPrompt(input) },
    ];

    if (input.markdownText && input.markdownText.trim()) {
      content.push({
        type: "text",
        text: `\n--- NOTIZINHALT ---\n${input.markdownText.slice(0, 24000)}`,
      });
    }
    if (input.binaryBase64 && input.mimeType?.startsWith("image/")) {
      content.push({
        type: "image_url",
        image_url: {
          url: `data:${input.mimeType};base64,${input.binaryBase64}`,
        },
      });
    } else if (input.mimeType?.startsWith("audio/")) {
      content.push({
        type: "text",
        text: "Hinweis: Dies ist eine Audio-Sprachnotiz. Direkte Audio-Transkription wird im OpenAI-Chat-Modus nicht unterstützt (bitte Gemini wählen oder vorab transkribieren).",
      });
    }

    const res = await this.http({
      url: "https://api.openai.com/v1/chat/completions",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        temperature: 0.1,
        response_format: { type: "json_object" },
        messages: [{ role: "user", content }],
      }),
    });

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`OpenAI extract failed (${res.status}): ${res.text.slice(0, 200)}`);
    }

    const data = res.json as { choices?: Array<{ message?: { content?: string } }> };
    const text = data.choices?.[0]?.message?.content ?? "{}";
    return normalizeExtraction(safeParseJson<Partial<ExtractionResult>>(text), input.path);
  }

  async embed(text: string): Promise<number[]> {
    const res = await this.http({
      url: "https://api.openai.com/v1/embeddings",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.embeddingModel,
        input: text.slice(0, 8000),
      }),
    });

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`OpenAI embed failed (${res.status}): ${res.text.slice(0, 200)}`);
    }

    const data = res.json as { data?: Array<{ embedding?: number[] }> };
    return data.data?.[0]?.embedding ?? [];
  }

  async nameCluster(noteSummaries: string[]): Promise<{ name: string; summary: string }> {
    const prompt = [
      "Benenne diesen Themen-Cluster für ein persönliches deutsches Second Brain.",
      "Antworte ausschließlich als JSON: {\"name\": \"2-4 Wörter\", \"summary\": \"1 kurzer Satz\"}.",
      "",
      "Notizen im Cluster:",
      ...noteSummaries.slice(0, 12).map((s) => `- ${s}`),
    ].join("\n");

    const res = await this.http({
      url: "https://api.openai.com/v1/chat/completions",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        temperature: 0.2,
        response_format: { type: "json_object" },
        messages: [{ role: "user", content: prompt }],
      }),
    });

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`OpenAI nameCluster failed (${res.status})`);
    }

    const data = res.json as { choices?: Array<{ message?: { content?: string } }> };
    const text = data.choices?.[0]?.message?.content ?? "{}";
    const parsed = safeParseJson<{ name?: string; summary?: string }>(text);
    return {
      name: parsed.name?.trim() || "Thema",
      summary: parsed.summary?.trim() || "",
    };
  }

  async synthesizePeriod(recentEntries: string[], referenceDateIso: string): Promise<string> {
    const prompt = buildSynthesisPrompt(recentEntries, referenceDateIso);
    const res = await this.http({
      url: "https://api.openai.com/v1/chat/completions",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        temperature: 0.3,
        messages: [{ role: "user", content: prompt }],
      }),
    });

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`OpenAI synthesizePeriod failed (${res.status})`);
    }
    const data = res.json as { choices?: Array<{ message?: { content?: string } }> };
    return data.choices?.[0]?.message?.content?.trim() || "";
  }
}

/**
 * Offline / Heuristic Fallback Provider:
 * Ermöglicht sofortiges Testen ohne API-Key (parst Markdown-Tasks, Überschriften,
 * einfache Wort-Vektoren).
 */
export class LocalFallbackProvider implements AIProvider {
  readonly name = "local";

  async extract(input: ExtractInput): Promise<ExtractionResult> {
    const text = input.markdownText ?? "";
    const lines = text.split(/\r?\n/);
    const heading = lines.find((l) => /^#\s+/.test(l))?.replace(/^#\s+/, "").trim();
    const fallbackTitle = input.path
      .split("/")
      .pop()
      ?.replace(/\.excalidraw\.md$|\.md$|\.[^.]+$/i, "") || "Notiz";

    const tasks = parseMarkdownTasks(text, input.path);

    const plainLines = lines
      .filter((l) => l.trim() && !l.startsWith("#") && !l.startsWith("---") && !/^\s*[-*]\s+\[[ xX]\]/.test(l))
      .slice(0, 2);

    const tokens = (text.match(/[A-ZÄÖÜ][a-zäöüß]{3,}/g) ?? [])
      .filter((w) => !["Diese", "Dieser", "Dieses", "Heute", "Morgen", "Nicht"].includes(w));
    const uniqueEntities = Array.from(new Set(tokens)).slice(0, 6);

    return {
      title: heading || fallbackTitle,
      summary: plainLines.join(" ").slice(0, 180) || `${input.kind}-Eintrag (${fallbackTitle})`,
      transcriptOrOcr: input.kind === "note" ? null : `Anhang erkannt (${input.kind})`,
      entities: uniqueEntities,
      tasks,
    };
  }

  async embed(text: string): Promise<number[]> {
    // Deterministic 64-dim bag-of-trigrams/words hash embedding (pure JS, mobile-safe)
    const dim = 64;
    const vec = new Array<number>(dim).fill(0);
    const words = text
      .toLowerCase()
      .replace(/[^a-zäöüß0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3);

    for (const word of words) {
      let hash = 2166136261;
      for (let i = 0; i < word.length; i++) {
        hash ^= word.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
      const idx = Math.abs(hash) % dim;
      vec[idx] += 1;
    }

    const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0)) || 1;
    return vec.map((v) => v / norm);
  }

  async nameCluster(noteSummaries: string[]): Promise<{ name: string; summary: string }> {
    const first = noteSummaries[0] ?? "Thema";
    const name = first.split(":")[0].trim().slice(0, 28) || "Thema";
    return {
      name,
      summary: `${noteSummaries.length} zusammengehörige Notizen.`,
    };
  }

  async synthesizePeriod(recentEntries: string[], referenceDateIso: string): Promise<string> {
    return [
      `## Rückblick (${referenceDateIso})`,
      "",
      `${recentEntries.length} aktive Einträge in den letzten 14 Tagen:`,
      "",
      ...recentEntries.slice(0, 10).map((e) => `- ${e}`),
      "",
      "_Hinweis: Mit aktiviertem OpenAI- oder Gemini-Key erstellt Brain2 hier eine tiefere Muster- & Projekt-Synthese._",
    ].join("\n");
  }
}

export function createProvider(settings: BrainSettings, http: HttpClient): AIProvider {
  if (settings.provider === "gemini" && settings.geminiApiKey.trim()) {
    return new GeminiProvider(
      settings.geminiApiKey.trim(),
      settings.geminiModel,
      settings.geminiEmbeddingModel,
      http
    );
  }
  if (settings.provider === "openai" && settings.openaiApiKey.trim()) {
    return new OpenAIProvider(
      settings.openaiApiKey.trim(),
      settings.openaiModel,
      settings.openaiEmbeddingModel,
      http
    );
  }
  return new LocalFallbackProvider();
}
