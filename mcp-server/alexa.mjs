/**
 * brain² Alexa Custom Skill Handler & Nightly Shopping List Cleanup
 * Zero external dependencies — runs right on your Raspberry Pi 4 behind Tailscale Funnel (POST /alexa).
 *
 * Features:
 * - Voice Profile Access Control via `Alexa_Rechte.md` in your Obsidian Vault (`ich`, `familie`, `gast`)
 * - Fast deterministic path (0 API cost) for Einkaufszettel add/remove/read, quick @inbox capture, and WhoAmI
 * - Smart gpt-4o-mini tool-calling path (using your existing OpenAI key from brain² data.json) for complex
 *   requests like "packe die Zutaten für Rezept XY auf den Einkaufszettel", "welche Urlaubsideen für den Sommer?",
 *   "welche Aufgaben stehen diese Woche an?", etc.
 * - Nightly 03:00 cleanup of checked `- [x]` items in `Einkaufszettel.md`
 */

import fs from "node:fs";
import path from "node:path";

const DEFAULT_SHOPPING_FILE = "Privat/Einkaufszettel.md";
const DEFAULT_RIGHTS_FILE = "Alexa_Rechte.md";

const DEFAULT_RIGHTS_TEMPLATE = `---
brain_role: reference
---

# Alexa Rechte & Stimmprofile

Hier steuerst du, welche erkannte Alexa-Stimme worauf zugreifen darf.
Sage einfach: „Alexa, frag Hauswichtel, wer ich bin“ — die erkannte Stimm-ID erscheint dann unten unter „Zuletzt gesehene Stimm-IDs“ zum einfachen Kopieren.

## Stimmen
- owner:
- familie:

## Rechte
- einkaufszettel: jeder
- watchlist: familie
- rezepte: familie
- notizen: familie
- suche: owner
- briefing: owner
- arbeit: owner

## Zuletzt gesehene Stimm-IDs
`;

function stripMarkdownForSpeech(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, a, b) => b || a)
    .replace(/[*_`#>-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function buildAlexaResponse(speechText, opts = {}) {
  const cleanSpeech = stripMarkdownForSpeech(speechText) || "Erledigt.";
  const shouldEndSession = opts.shouldEndSession !== false;
  const response = {
    outputSpeech: {
      type: "PlainText",
      text: cleanSpeech.slice(0, 1200),
    },
    shouldEndSession,
  };
  if (opts.reprompt && !shouldEndSession) {
    response.reprompt = {
      outputSpeech: {
        type: "PlainText",
        text: stripMarkdownForSpeech(opts.reprompt),
      },
    };
  }
  return {
    version: "1.0",
    response,
  };
}

/**
 * Parses `<brainFolder>/Alexa_Rechte.md` for voice IDs (`owner`, `familie`) and capability rules (`jeder`, `familie`, `owner`).
 * Automatically migrates an existing root `Alexa_Rechte.md` into `<brainFolder>/Alexa_Rechte.md`.
 */
export function loadAlexaPermissions(vaultPath, brainFolder = "_brain") {
  const cleanBrain = String(brainFolder || "_brain").replace(/^\/+|\/+$/g, "").trim() || "_brain";
  const brainDir = path.join(vaultPath, cleanBrain);
  const rightsPath = path.join(brainDir, DEFAULT_RIGHTS_FILE);
  const legacyRootPath = path.join(vaultPath, DEFAULT_RIGHTS_FILE);

  if (!fs.existsSync(rightsPath)) {
    try {
      fs.mkdirSync(brainDir, { recursive: true });
      if (fs.existsSync(legacyRootPath)) {
        fs.renameSync(legacyRootPath, rightsPath);
      } else {
        fs.writeFileSync(rightsPath, DEFAULT_RIGHTS_TEMPLATE, "utf8");
      }
    } catch {
      // Ignore write error if read-only
    }
  }

  const voices = { owner: new Set(), familie: new Set() };
  const rules = {
    einkaufszettel: "jeder",
    watchlist: "familie",
    rezepte: "familie",
    notizen: "familie",
    suche: "owner",
    briefing: "owner",
    arbeit: "owner",
  };

  if (!fs.existsSync(rightsPath)) {
    return { voices, rules, rightsPath };
  }

  const lines = fs.readFileSync(rightsPath, "utf8").split(/\r?\n/);
  let section = "";
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (/^##?\s+stimmen/i.test(line)) {
      section = "stimmen";
      continue;
    }
    if (/^##?\s+rechte/i.test(line)) {
      section = "rechte";
      continue;
    }
    if (/^##?\s+/.test(line)) {
      section = "";
      continue;
    }
    const m = /^[-*]\s*([^:]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].trim().toLowerCase();
    const val = m[2].trim();
    if (!val) continue;

    if (section === "stimmen") {
      const ids = val.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
      if (key === "owner" || key === "ich" || key === "admin") {
        for (const id of ids) voices.owner.add(id);
      } else {
        for (const id of ids) voices.familie.add(id);
      }
    } else if (section === "rechte") {
      const level = val.toLowerCase();
      if (
        level === "jeder" ||
        level === "alle" ||
        level === "familie" ||
        level === "owner" ||
        level === "ich" ||
        level === "niemand"
      ) {
        rules[key] = level === "alle" ? "jeder" : level === "ich" ? "owner" : level;
      }
    }
  }

  return { voices, rules, rightsPath };
}

export function resolveVoiceRole(personId, voices) {
  if (!personId) return "gast";
  if (voices.owner.has(personId)) return "owner";
  if (voices.familie.has(personId)) return "familie";
  return "gast";
}

export function isRoleAllowed(role, capability, rules) {
  const required = rules[capability] || "owner";
  if (required === "niemand") return false;
  if (required === "jeder") return true;
  if (required === "familie") return role === "owner" || role === "familie";
  if (required === "owner" || required === "ich") return role === "owner";
  return false;
}

function recordSeenPersonId(rightsPath, personId) {
  if (!personId || !fs.existsSync(rightsPath)) return;
  try {
    const content = fs.readFileSync(rightsPath, "utf8");
    if (content.includes(personId)) return;
    const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
    const updated = `${content.trimEnd()}\n- ${stamp}: ${personId}\n`;
    fs.writeFileSync(rightsPath, updated, "utf8");
  } catch {
    // Non-fatal
  }
}

export function resolveShoppingListRelPath(vaultPath, preferred = DEFAULT_SHOPPING_FILE) {
  const cleanPref = String(preferred || DEFAULT_SHOPPING_FILE).replace(/^\/+/, "");
  if (fs.existsSync(path.join(vaultPath, cleanPref))) return cleanPref;
  // Also match case-variant folder (e.g. `privat/Einkaufszettel.md`) or legacy root file
  const candidates = ["Privat/Einkaufszettel.md", "privat/Einkaufszettel.md", "Einkaufszettel.md"];
  for (const rel of candidates) {
    if (fs.existsSync(path.join(vaultPath, rel))) return rel;
  }
  return cleanPref;
}

/**
 * Removes checked `- [x]` items from `Privat/Einkaufszettel.md` cleanly (keeps headings & open `- [ ]` items).
 */
export function cleanupCheckedShoppingItems(vaultPath, shoppingFile = DEFAULT_SHOPPING_FILE) {
  const rel = resolveShoppingListRelPath(vaultPath, shoppingFile);
  const full = path.join(vaultPath, rel);
  if (!fs.existsSync(full)) return { removed: 0 };
  const raw = fs.readFileSync(full, "utf8");
  const lines = raw.split(/\r?\n/);
  let removed = 0;
  const kept = lines.filter((line) => {
    if (/^\s*-\s*\[[xX]\]\s+/.test(line)) {
      removed++;
      return false;
    }
    return true;
  });
  if (removed > 0) {
    fs.writeFileSync(full, kept.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n", "utf8");
  }
  return { removed };
}

/**
 * Starts a lightweight background timer that cleans checked items from `Privat/Einkaufszettel.md` every night at 03:00.
 */
export function startNightlyShoppingCleanup(vaultPath, shoppingFile = DEFAULT_SHOPPING_FILE) {
  let lastCleanupDate = "";
  const tick = () => {
    const now = new Date();
    if (now.getHours() !== 3) return;
    const todayKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
    if (lastCleanupDate === todayKey) return;
    lastCleanupDate = todayKey;
    try {
      const res = cleanupCheckedShoppingItems(vaultPath, shoppingFile);
      if (res.removed > 0) {
        console.log(
          `[brain²] Nächtliches Einkaufszettel-Aufräumen: ${res.removed} abgehakte Einträge entfernt.`
        );
      }
    } catch {
      // Non-fatal
    }
  };
  const timer = setInterval(tick, 10 * 60 * 1000);
  if (typeof timer.unref === "function") timer.unref();
  return timer;
}

function ensureShoppingListFile(vaultPath) {
  const rel = resolveShoppingListRelPath(vaultPath);
  const full = path.join(vaultPath, rel);
  if (!fs.existsSync(full)) {
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(
      full,
      "---\ntags: [einkaufszettel]\nbrain_role: active\n---\n\n# Einkaufszettel\n\n",
      "utf8"
    );
  }
  return { full, rel };
}

function addItemsToShoppingList(vaultPath, itemsText) {
  const { full } = ensureShoppingListFile(vaultPath);
  const rawItems = String(itemsText || "")
    .split(/\s*(?:,| und )\s*/i)
    .map((s) => s.trim())
    .filter(Boolean);
  if (rawItems.length === 0) return [];

  const existing = fs.readFileSync(full, "utf8").trimEnd();
  const additions = rawItems.map((item) => `- [ ] ${item}`);
  fs.writeFileSync(full, `${existing}\n${additions.join("\n")}\n`, "utf8");
  return rawItems;
}

function readOpenShoppingItems(vaultPath) {
  const rel = resolveShoppingListRelPath(vaultPath);
  const full = path.join(vaultPath, rel);
  if (!fs.existsSync(full)) return [];
  const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
  return lines
    .filter((l) => /^\s*-\s*\[\s\]\s+/.test(l))
    .map((l) => l.replace(/^\s*-\s*\[\s\]\s+/, "").trim())
    .filter(Boolean);
}

/**
 * Runs a fast gpt-4o-mini tool-calling loop with strict voice-permission enforcement.
 */
async function runSmartAlexaAgent(utterance, role, rules, deps) {
  const brainData = deps.loadBrainIndex();
  const apiKey =
    process.env.OPENAI_API_KEY || brainData?.settings?.openaiApiKey || "";
  if (!apiKey) {
    return "Für freie Fragen brauche ich einen OpenAI-Key in den brain²-Einstellungen. Einfache Befehle wie Einkaufszettel oder Notizen funktionieren aber sofort.";
  }

  const canWork = isRoleAllowed(role, "arbeit", rules);
  const canSearch = isRoleAllowed(role, "suche", rules);
  const canRecipes = isRoleAllowed(role, "rezepte", rules);
  const canBriefing = isRoleAllowed(role, "briefing", rules);
  const canShopping = isRoleAllowed(role, "einkaufszettel", rules);
  const canCapture = isRoleAllowed(role, "notizen", rules);

  const allowedTools = [];
  if (canBriefing) {
    allowedTools.push({
      type: "function",
      function: {
        name: "brain2_briefing",
        description: "Liest heutige Aufgaben (_Today.md) und Wochen-Synthese.",
        parameters: {
          type: "object",
          properties: {
            domain: { type: "string", enum: canWork ? ["all", "work", "personal"] : ["personal"] },
          },
        },
      },
    });
  }
  if (canSearch || canRecipes) {
    allowedTools.push({
      type: "function",
      function: {
        name: "brain2_search",
        description: "Sucht Notizen, Ideen, Rezepte oder Urlaubsnotizen im Vault.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string" },
            domain: { type: "string", enum: canWork ? ["all", "work", "personal"] : ["personal"] },
            limit: { type: "number" },
          },
        },
      },
    });
    allowedTools.push({
      type: "function",
      function: {
        name: "brain2_read_note",
        description: "Liest den vollen Inhalt einer gefundenen Notiz (z. B. Rezept-Zutaten).",
        parameters: {
          type: "object",
          properties: { note_path: { type: "string" } },
          required: ["note_path"],
        },
      },
    });
  }
  if (canShopping) {
    allowedTools.push({
      type: "function",
      function: {
        name: "shopping_add",
        description: "Setzt eine oder mehrere Zutaten/Artikel auf den Einkaufszettel.",
        parameters: {
          type: "object",
          properties: {
            items: { type: "array", items: { type: "string" } },
          },
          required: ["items"],
        },
      },
    });
    allowedTools.push({
      type: "function",
      function: {
        name: "shopping_remove",
        description: "Streicht einen Artikel vom Einkaufszettel (hakt ihn ab).",
        parameters: {
          type: "object",
          properties: { item: { type: "string" } },
          required: ["item"],
        },
      },
    });
  }
  if (canCapture) {
    allowedTools.push({
      type: "function",
      function: {
        name: "brain2_capture",
        description: "Speichert eine neue Notiz oder Idee in @inbox/.",
        parameters: {
          type: "object",
          properties: {
            title: { type: "string" },
            content: { type: "string" },
            tags: { type: "array", items: { type: "string" } },
          },
          required: ["title", "content"],
        },
      },
    });
  }

  if (allowedTools.length === 0) {
    return "Für deine Stimme ist diese Funktion leider nicht freigegeben.";
  }

  const messages = [
    {
      role: "system",
      content: [
        "Du bist die knappe, freundliche deutsche Sprachstimme von brain² über Alexa.",
        "Antworte IMMER in 1 bis 3 kurzen, natürlich gesprochenen Sätzen ohne Markdown, ohne Sternchen und ohne Klammern.",
        `Aktuelle erkannte Stimme: ${role}. Nutze nur die freigegebenen Werkzeuge.`,
        "Wenn der Nutzer Zutaten eines Rezepts auf die Einkaufsliste setzen will: suche erst das Rezept, lies es mit brain2_read_note und füge dann die Zutaten per shopping_add hinzu.",
      ].join(" "),
    },
    { role: "user", content: utterance },
  ];

  const model = brainData?.settings?.openaiModel || "gpt-4o-mini";

  for (let step = 0; step < 4; step++) {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        messages,
        tools: allowedTools,
        tool_choice: "auto",
      }),
    });

    if (!res.ok) {
      return "Ich konnte gerade keine Verbindung zur KI herstellen.";
    }
    const data = await res.json();
    const msg = data?.choices?.[0]?.message;
    if (!msg) return "Ich habe dazu leider keine Antwort bekommen.";
    messages.push(msg);

    if (!Array.isArray(msg.tool_calls) || msg.tool_calls.length === 0) {
      return msg.content || "Erledigt.";
    }

    for (const tc of msg.tool_calls) {
      const fnName = tc.function?.name;
      let fnArgs = {};
      try {
        fnArgs = JSON.parse(tc.function?.arguments || "{}");
      } catch {
        fnArgs = {};
      }

      let toolOutput = "";
      try {
        if (fnName === "brain2_briefing" && canBriefing) {
          toolOutput = deps.handleBriefing({
            domain: canWork ? fnArgs.domain || "all" : "personal",
            include_synthesis: true,
          });
        } else if (fnName === "brain2_search" && (canSearch || canRecipes)) {
          toolOutput = deps.handleSearch({
            query: fnArgs.query || "",
            domain: canWork ? fnArgs.domain || "all" : "personal",
            limit: fnArgs.limit || 6,
          });
        } else if (fnName === "brain2_read_note" && (canSearch || canRecipes)) {
          toolOutput = deps.handleReadNote({ note_path: fnArgs.note_path });
        } else if (fnName === "shopping_add" && canShopping) {
          const added = addItemsToShoppingList(
            deps.vaultPath,
            Array.isArray(fnArgs.items) ? fnArgs.items.join(", ") : String(fnArgs.items || "")
          );
          toolOutput = `Auf den Einkaufszettel gesetzt: ${added.join(", ")}`;
        } else if (fnName === "shopping_remove" && canShopping) {
          const { rel } = ensureShoppingListFile(deps.vaultPath);
          toolOutput = deps.handleCompleteTask({
            note_path: rel,
            task_query: fnArgs.item || "",
          });
        } else if (fnName === "brain2_capture" && canCapture) {
          toolOutput = deps.handleCapture({
            title: fnArgs.title || "Sprachnotiz",
            content: fnArgs.content || utterance,
            tags: fnArgs.tags || [],
            source: "alexa",
          });
        } else {
          toolOutput = "Zugriff für diese Stimme nicht erlaubt.";
        }
      } catch (err) {
        toolOutput = `Fehler: ${err?.message || String(err)}`;
      }

      messages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: String(toolOutput).slice(0, 6000),
      });
    }
  }

  return "Ich habe deine Anfrage verarbeitet.";
}

/**
 * Main Alexa Custom Skill JSON handler (POST /alexa).
 */
export async function handleAlexaRequest(body, deps) {
  const expectedSkillId = (process.env.BRAIN2_ALEXA_SKILL_ID || "").trim();
  const incomingSkillId = body?.session?.application?.applicationId || body?.context?.System?.application?.applicationId || "";
  if (expectedSkillId && incomingSkillId !== expectedSkillId) {
    return { statusCode: 403, payload: { error: "Skill-ID stimmt nicht überein." } };
  }

  const req = body?.request || {};
  const reqType = req.type || "";
  const personId = body?.context?.System?.person?.personId || "";
  const { voices, rules, rightsPath } = loadAlexaPermissions(
    deps.vaultPath,
    deps.brainFolder || "_brain"
  );
  const role = resolveVoiceRole(personId, voices);

  if (personId && role === "gast") {
    recordSeenPersonId(rightsPath, personId);
  }

  if (reqType === "SessionEndedRequest") {
    return { statusCode: 200, payload: { version: "1.0", response: {} } };
  }

  if (reqType === "LaunchRequest") {
    const greeting =
      role === "owner"
        ? "Hallo! Was soll ich mir merken, suchen oder auf den Einkaufszettel setzen?"
        : "Hallo! Was darf ich auf den Einkaufszettel setzen oder für dich nachsehen?";
    return {
      statusCode: 200,
      payload: buildAlexaResponse(greeting, {
        shouldEndSession: false,
        reprompt: "Sag zum Beispiel: setze Hafermilch auf den Einkaufszettel.",
      }),
    };
  }

  if (reqType !== "IntentRequest") {
    return {
      statusCode: 200,
      payload: buildAlexaResponse("Das habe ich leider nicht verstanden."),
    };
  }

  const intentName = req.intent?.name || "";
  const slots = req.intent?.slots || {};
  const slotVal = (name) => String(slots?.[name]?.value || "").trim();

  if (intentName === "AMAZON.StopIntent" || intentName === "AMAZON.CancelIntent") {
    return { statusCode: 200, payload: buildAlexaResponse("Alles klar, bis später.") };
  }

  if (intentName === "AMAZON.HelpIntent") {
    return {
      statusCode: 200,
      payload: buildAlexaResponse(
        "Du kannst sagen: setze Milch auf den Einkaufszettel, notiere eine Idee, oder frag mich nach deinem Briefing oder Rezepten.",
        { shouldEndSession: false }
      ),
    };
  }

  if (intentName === "WhoAmIIntent") {
    if (!personId) {
      return {
        statusCode: 200,
        payload: buildAlexaResponse(
          "Ich habe gerade kein Stimmprofil erkannt. Du hast aktuell Gast-Rechte."
        ),
      };
    }
    recordSeenPersonId(rightsPath, personId);
    const shortId = personId.slice(-6);
    return {
      statusCode: 200,
      payload: buildAlexaResponse(
        `Ich erkenne dich als ${role}. Deine Stimm-ID endet auf ${shortId} und wurde in Alexa Rechte punkt M D notiert.`
      ),
    };
  }

  // Fast deterministic intents (0 API cost)
  if (intentName === "AddShoppingIntent") {
    if (!isRoleAllowed(role, "einkaufszettel", rules)) {
      return {
        statusCode: 200,
        payload: buildAlexaResponse("Der Einkaufszettel ist für deine Stimme nicht freigegeben."),
      };
    }
    const item = slotVal("item");
    if (!item) {
      return {
        statusCode: 200,
        payload: buildAlexaResponse("Was soll ich auf den Einkaufszettel setzen?", {
          shouldEndSession: false,
        }),
      };
    }
    if (/\bzutaten\s+(?:für|fuer|von)\b/i.test(item)) {
      if (!isRoleAllowed(role, "rezepte", rules)) {
        return {
          statusCode: 200,
          payload: buildAlexaResponse("Rezepte sind für deine Stimme nicht freigegeben."),
        };
      }
      const answer = await runSmartAlexaAgent(
        `Der Nutzer möchte: "Setze ${item} auf den Einkaufszettel". Suche das passende Rezept mit brain2_search, lies die Zutaten mit brain2_read_note und setze alle nötigen Zutaten mit shopping_add auf den Einkaufszettel.`,
        role,
        rules,
        deps
      );
      return { statusCode: 200, payload: buildAlexaResponse(answer) };
    }
    const added = addItemsToShoppingList(deps.vaultPath, item);
    return {
      statusCode: 200,
      payload: buildAlexaResponse(`Ich habe ${added.join(" und ")} auf den Einkaufszettel gesetzt.`),
    };
  }

  if (intentName === "RemoveShoppingIntent") {
    if (!isRoleAllowed(role, "einkaufszettel", rules)) {
      return {
        statusCode: 200,
        payload: buildAlexaResponse("Der Einkaufszettel ist für deine Stimme nicht freigegeben."),
      };
    }
    const item = slotVal("item");
    if (!item) {
      return {
        statusCode: 200,
        payload: buildAlexaResponse("Was soll ich vom Einkaufszettel streichen?", {
          shouldEndSession: false,
        }),
      };
    }
    const { rel } = ensureShoppingListFile(deps.vaultPath);
    const msg = deps.handleCompleteTask({
      note_path: rel,
      task_query: item,
    });
    const ok = !msg.startsWith("Keine offene Aufgabe");
    return {
      statusCode: 200,
      payload: buildAlexaResponse(
        ok ? `Ich habe ${item} vom Einkaufszettel gestrichen.` : `Ich habe ${item} auf dem Einkaufszettel nicht gefunden.`
      ),
    };
  }

  if (intentName === "ReadShoppingIntent") {
    if (!isRoleAllowed(role, "einkaufszettel", rules)) {
      return {
        statusCode: 200,
        payload: buildAlexaResponse("Der Einkaufszettel ist für deine Stimme nicht freigegeben."),
      };
    }
    const openItems = readOpenShoppingItems(deps.vaultPath);
    if (openItems.length === 0) {
      return {
        statusCode: 200,
        payload: buildAlexaResponse("Dein Einkaufszettel ist aktuell leer."),
      };
    }
    return {
      statusCode: 200,
      payload: buildAlexaResponse(
        `Auf dem Einkaufszettel stehen: ${openItems.slice(0, 12).join(", ")}.`
      ),
    };
  }

  if (intentName === "CaptureNoteIntent") {
    if (!isRoleAllowed(role, "notizen", rules)) {
      return {
        statusCode: 200,
        payload: buildAlexaResponse("Notizen aufnehmen ist für deine Stimme nicht freigegeben."),
      };
    }
    const text = slotVal("noteText");
    if (!text) {
      return {
        statusCode: 200,
        payload: buildAlexaResponse("Was soll ich notieren?", { shouldEndSession: false }),
      };
    }
    const shortTitle = text.split(/\s+/).slice(0, 5).join(" ");
    deps.handleCapture({
      title: shortTitle,
      content: text,
      source: `alexa-${role}`,
    });
    return {
      statusCode: 200,
      payload: buildAlexaResponse(`Alles klar, ich habe es in deiner Inbox gespeichert.`),
    };
  }

  if (intentName === "BriefingIntent") {
    if (!isRoleAllowed(role, "briefing", rules)) {
      return {
        statusCode: 200,
        payload: buildAlexaResponse(
          "Dein persönliches Briefing ist nur für deine eigene Stimme freigegeben."
        ),
      };
    }
    const answer = await runSmartAlexaAgent(
      "Gib mir ein ganz kurzes gesprochenes Tagesbriefing aus meinem Second Brain: die 3 wichtigsten offenen Aufgaben für heute und diese Woche.",
      role,
      rules,
      deps
    );
    return { statusCode: 200, payload: buildAlexaResponse(answer) };
  }

  // Free-speech / smart queries (any topic: recipes, vacation, ideas, search, projects, etc.)
  const freeQuery = slotVal("query") || slotVal("noteText") || slotVal("item");
  if (intentName === "AskBrainIntent" && freeQuery) {
    const prompt = `Der Nutzer fragt nach seinen Notizen: "${freeQuery}". Suche ZUERST mit brain2_search nach den passenden Schlüsselwörtern (lies bei Treffern relevante Notizen mit brain2_read_note) und fasse konkret zum Vorlesen zusammen, was dazu in seinem Second Brain steht. Stelle keine Gegenfrage ohne vorher gesucht zu haben.`;
    const answer = await runSmartAlexaAgent(prompt, role, rules, deps);
    return { statusCode: 200, payload: buildAlexaResponse(answer) };
  }

  return {
    statusCode: 200,
    payload: buildAlexaResponse(
      "Das habe ich nicht genau verstanden. Frag mich zum Beispiel nach deinem Briefing, Rezepten oder dem Einkaufszettel.",
      { shouldEndSession: false }
    ),
  };
}
