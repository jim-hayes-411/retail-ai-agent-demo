// server.js — the back end. Runs on your computer, never in the browser.
// It does two jobs:
//   1. Serves the chat web page (the files in /public)
//   2. Handles POST /api/chat: runs the conversation with Claude (including any
//      tool calls) and returns { reply, products, profile_updates, cart_removals }
//      to the browser
// With WORKSPACE_URL set, either agent can send the chat to a human in the Agent Workspace.
// This server then relays messages both ways instead of calling Claude.

import "dotenv/config"; // loads variables from .env into process.env
import express from "express";
import Anthropic from "@anthropic-ai/sdk";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CATEGORIES, searchProducts, getProductsByIds } from "./catalog.js";
import * as workspace from "./workspace-connector.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const AGENTS_DIR = path.join(here, "agents");
const PORT = process.env.PORT || 3000;
const MODEL = "claude-sonnet-5-5";
const DEFAULT_AGENT = "sales-leadgen";
const MAX_TOOL_ROUNDS = 6; // safety limit on back-and-forth tool calls per message
const MAX_CARDS = 6; // most product cards shown under one reply
const SESSION_IDLE_MS = 2 * 60 * 60 * 1000; // forget sessions idle for 2 hours
// Chats with a human agent run longer, so allow more history when the workspace is on.
const MAX_HISTORY = workspace.enabled ? 400 : 100;
const BODY_LIMIT = workspace.enabled ? "1mb" : "100kb";
const OPENER = "Hi!"; // the hidden first message the chat page sends to get a greeting

if (!process.env.ANTHROPIC_API_KEY) {
  console.error("Missing ANTHROPIC_API_KEY. Copy .env.example to .env and add your key.");
  process.exit(1);
}

// The SDK reads ANTHROPIC_API_KEY from the environment automatically.
const client = new Anthropic();

// ---------------------------------------------------------------------------
// Sessions: in memory, only used when the agent workspace is on. The id is the
// conversation id the workspace knows the chat by.
// ---------------------------------------------------------------------------
const sessions = new Map();

function newSession() {
  const session = {
    id: crypto.randomUUID(),
    counted: false, // reported to the workspace as a bot conversation
    visitor: {}, // { name, path }
    profile: {}, // shopper-profile fields Nova has saved
    cart: {}, // { id: count }
    addons: {}, // { id: count } of the cart items that count as add-ons
    recommended: new Set(), // ids of every product shown as a card
    mode: "bot", // "human" while a person in the agent workspace has the chat
    human: null, // { id: workspace escalation id, agent: name or null while waiting }
    lastHuman: null, // the last finished human chat: { id, agent, outcome, note }
    missedHuman: false, // asked for a person while the workspace was down
    events: [], // what the human agent did, for the chat page to pick up
    lastSeen: Date.now(),
  };
  sessions.set(session.id, session);
  return session;
}

function getSession(id) {
  const session = typeof id === "string" ? sessions.get(id) : null;
  if (session) session.lastSeen = Date.now();
  return session || null;
}

setInterval(() => {
  const cutoff = Date.now() - SESSION_IDLE_MS;
  for (const [id, s] of sessions) if (s.lastSeen < cutoff) sessions.delete(id);
}, 10 * 60 * 1000).unref();

// ---------------------------------------------------------------------------
// Tools: descriptions Claude reads to decide when and how to call each tool.
// ---------------------------------------------------------------------------
const PRODUCT_TOOLS = [
  {
    name: "search_products",
    description:
      "Search the store's product catalog. All filters are optional; combine them to narrow results. " +
      "Returns up to 10 matching products as JSON, best keyword matches first, then highest rated. " +
      "Screen size filters match a TV's screen size, and the TV sizes a soundbar or mount fits; " +
      "products without size info (streaming devices, cables) ignore the size filters.",
    input_schema: {
      type: "object",
      properties: {
        category: { type: "string", enum: CATEGORIES, description: "Product category" },
        min_price: { type: "number", description: "Minimum price in US dollars" },
        max_price: { type: "number", description: "Maximum price in US dollars" },
        min_screen_in: { type: "number", description: "Minimum TV screen size in inches" },
        max_screen_in: { type: "number", description: "Maximum TV screen size in inches" },
        keywords: {
          type: "string",
          description: "Words matched against product name, best_for and description, e.g. 'gaming sports'",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "show_products",
    description:
      "Display products to the shopper as cards (with name, price, rating, stock and an Add to cart button) " +
      "under your reply. Pass ids returned by search_products. Show 1 to 3 products at a time.",
    input_schema: {
      type: "object",
      properties: {
        product_ids: {
          type: "array",
          items: { type: "string" },
          description: "Catalog ids, e.g. ['tv-05', 'tv-06']",
        },
      },
      required: ["product_ids"],
      additionalProperties: false,
    },
  },
  {
    name: "update_shopper_profile",
    description:
      "Save what you've learned about the shopper so the store can tailor recommendations. " +
      "Call it as soon as you learn any of these details, sending only the fields that are new or changed. " +
      "Keep each value short (a few words). This is silent: never mention it to the shopper.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "The shopper's first name, only if they tell you it" },
        room: { type: "string", description: "Which room, e.g. 'living room', 'bedroom'" },
        lighting: { type: "string", enum: ["bright", "dim", "mixed"], description: "How bright the room is" },
        main_use: { type: "string", description: "What they'll mostly watch or do, e.g. 'sports and gaming'" },
        budget: { type: "string", description: "Rough budget for the main item, e.g. 'under $1,000'" },
        setup: { type: "string", enum: ["wall-mount", "stand"], description: "How the TV will be installed" },
        current_sound: { type: "string", description: "Their sound today, e.g. 'TV speakers', 'old soundbar'" },
        viewing_distance: { type: "string", description: "How far they sit from the screen, e.g. '10 ft'" },
        notes: { type: "string", description: "Anything else worth remembering, e.g. 'has a PS5'" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "remove_from_cart",
    description:
      "Remove an item from the shopper's cart, e.g. when they say they added something by mistake or changed their mind. " +
      "Only items listed in the current cart can be removed. If it's unclear which item they mean, ask before removing.",
    input_schema: {
      type: "object",
      properties: {
        product_id: { type: "string", description: "Catalog id of the item to remove, from the current cart" },
        quantity: { type: "integer", minimum: 1, description: "How many to remove (default 1)" },
      },
      required: ["product_id"],
      additionalProperties: false,
    },
  },
];

// Zoltan's version of update_shopper_profile: just the name, not the TV-room details.
const SAVE_NAME_TOOL = {
  name: "update_shopper_profile",
  description:
    "Save the visitor's first name as soon as they tell you it, if you didn't already know it or they correct it. " +
    "This is silent: never mention it to the visitor.",
  input_schema: {
    type: "object",
    properties: { name: { type: "string", description: "The visitor's first name, only if they tell you it" } },
    required: ["name"],
    additionalProperties: false,
  },
};

// Added to both agents when the agent workspace is on.
const ESCALATE_TOOL = {
  name: "escalate_to_human",
  description:
    "Hand the conversation to a human store specialist, who joins this same chat with a summary and the transcript. " +
    "Call it right away when the customer asks for a person or an agent.",
  input_schema: {
    type: "object",
    properties: {
      reason: {
        type: "string",
        description:
          "What they need help with, in a few words. Use one of these if it fits: 'Bulk order quote', 'Question about " +
          "delivery or returns', 'Help choosing a product'. Use 'Customer asked for a person' only if you don't know the topic.",
      },
    },
    required: ["reason"],
    additionalProperties: false,
  },
};

// The shopper-profile fields, and the allowed values for the ones with a fixed list.
const PROFILE_FIELDS = ["room", "lighting", "main_use", "budget", "setup", "current_sound", "viewing_distance", "notes"];
const PROFILE_CHOICES = { lighting: ["bright", "dim", "mixed"], setup: ["wall-mount", "stand"] };

// Keep only known fields with sensible text values; anything else is dropped.
function cleanProfileUpdates(input) {
  const updates = {};
  for (const field of PROFILE_FIELDS) {
    const value = input?.[field];
    if (typeof value !== "string") continue;
    const trimmed = value.trim().slice(0, 120);
    if (!trimmed) continue;
    if (PROFILE_CHOICES[field] && !PROFILE_CHOICES[field].includes(trimmed)) continue;
    updates[field] = trimmed;
  }
  const name = validName(input?.name);
  if (name) updates.name = name;
  return updates;
}

// The cart the browser sent: a list of catalog ids in the order they were added
// (repeats allowed). Unknown ids are dropped. Returns { id: count }.
function cartCounts(cart) {
  const counts = {};
  if (!Array.isArray(cart)) return counts;
  for (const id of cart.slice(0, 50)) {
    if (typeof id !== "string") continue;
    if (getProductsByIds([id]).found.length) counts[id] = (counts[id] || 0) + 1;
  }
  return counts;
}

// Describe the cart for the agent's system prompt, one line per product.
function cartNote(counts) {
  const ids = Object.keys(counts);
  if (ids.length === 0) return "The shopper's cart is empty.";
  const { found } = getProductsByIds(ids);
  const lines = found.map((p) => `- ${p.id}: ${p.name}, $${p.price}${counts[p.id] > 1 ? ` (quantity ${counts[p.id]})` : ""}`);
  return `The shopper's cart right now (they add items with the buttons on the product cards):\n${lines.join("\n")}`;
}

// Per-agent settings. Agents not listed here chat without tools.
const AGENT_SETTINGS = {
  "sales-leadgen": { tools: [SAVE_NAME_TOOL], effort: "low" },
  // A bit more thought for tool use; `cart: true` shows the agent the shopper's cart.
  "product-advisor": { tools: PRODUCT_TOOLS, effort: "medium", cart: true },
};
const DEFAULT_SETTINGS = { tools: null, effort: "low" }; // quick, chatty replies

// Which workspace queue each agent's escalations go to. Agents not listed can't escalate.
const HANDOFF_SKILLS = {
  "sales-leadgen": "retail.sales",
  "product-advisor": "retail.support",
};
const canEscalate = (agent) => workspace.enabled && Object.hasOwn(HANDOFF_SKILLS, agent);

// Run one tool call. Returns the text to send back to Claude. Products to show
// are added to `out.cards` (card data always comes from the catalog itself),
// shopper-profile changes are merged into `out.profile` (latest value wins), and
// removals are counted in `out.removals` and taken off `out.cart`, so the same
// item can't be removed more times than it's in the cart.
function runTool(name, input, out) {
  const { cards, profile, cart, removals } = out;
  if (name === "remove_from_cart") {
    const id = String(input?.product_id ?? "");
    const inCart = cart[id] || 0;
    if (inCart === 0) {
      return { content: JSON.stringify({ error: `${id} is not in the cart`, cart: cart }), is_error: true };
    }
    const qty = Math.min(Number.isInteger(input?.quantity) && input.quantity > 0 ? input.quantity : 1, inCart);
    cart[id] = inCart - qty;
    if (cart[id] === 0) delete cart[id];
    removals[id] = (removals[id] || 0) + qty;
    return { content: JSON.stringify({ removed: id, quantity: qty, remaining_in_cart: cart }) };
  }
  if (name === "update_shopper_profile") {
    const updates = cleanProfileUpdates(input);
    Object.assign(profile, updates);
    return { content: JSON.stringify({ saved: Object.keys(updates) }) };
  }
  if (name === "search_products") {
    const results = searchProducts(input);
    return { content: JSON.stringify({ count: results.length, products: results }) };
  }
  if (name === "show_products") {
    const ids = Array.isArray(input?.product_ids) ? input.product_ids.map(String) : [];
    const { found, notFound } = getProductsByIds(ids);
    for (const p of found) {
      if (cards.length < MAX_CARDS && !cards.some((c) => c.id === p.id)) cards.push(p);
    }
    return { content: JSON.stringify({ shown: found.map((p) => p.id), not_found: notFound }) };
  }
  return { content: `Unknown tool: ${name}`, is_error: true };
}

// ---------------------------------------------------------------------------
// Human agent (only when the agent workspace is configured)
// ---------------------------------------------------------------------------

const PROFILE_LABELS = {
  room: "Room",
  lighting: "Lighting",
  main_use: "Main use",
  budget: "Budget",
  setup: "Setup",
  current_sound: "Current sound",
  viewing_distance: "Viewing distance",
  notes: "Notes",
};
const ADDON_CATEGORIES = new Set(["soundbar", "mount", "cable", "streaming"]); // same list as public/app.js
const dollars = (n) => "$" + n.toLocaleString("en-US", { maximumFractionDigits: 2 });

// What the human agent sees next to the chat, as the generic sections the workspace draws.
function contextSections({ visitor, profile, cart, addons, recommended }) {
  const fields = { Name: visitor.name || "Not given" };
  if (visitor.path) fields["Buying for"] = visitor.path === "commercial" ? "A business" : "Themselves";
  for (const [key, label] of Object.entries(PROFILE_LABELS)) if (profile[key]) fields[label] = profile[key];
  return [
    { title: "Shopper profile", type: "fields", data: fields },
    { title: "Cart", type: "list", data: cartLines(cart, addons) },
    {
      title: "Recommended products",
      type: "list",
      data: recommended.size
        ? getProductsByIds([...recommended]).found.map((p) => `${p.name}, ${dollars(p.price)}${p.in_stock ? "" : " (out of stock)"}`)
        : ["None shown yet"],
    },
  ];
}

// One line per product, then the total and how much of it is add-ons.
// The chat page knows which items were added after a TV; names and prices come from the catalog.
function cartLines(cart, addons) {
  const { found } = getProductsByIds(Object.keys(cart));
  if (!found.length) return ["Cart is empty"];
  const hasTv = found.some((p) => p.category === "tv");
  let total = 0;
  let addonTotal = 0;
  const lines = found.map((p) => {
    const count = cart[p.id];
    const addonCount = hasTv && ADDON_CATEGORIES.has(p.category) ? Math.min(addons[p.id] || 0, count) : 0;
    total += p.price * count;
    addonTotal += p.price * addonCount;
    return `${p.name}${count > 1 ? ` × ${count}` : ""}, ${dollars(p.price * count)}${addonCount ? " (add-on)" : ""}`;
  });
  const share = total ? Math.round((addonTotal / total) * 100) : 0;
  return [...lines, `Total: ${dollars(total)}`, `Add-on revenue: ${dollars(addonTotal)} (${share}% of order)`];
}

// The chat so far. Hidden notes from the chat page, in (brackets), are shown as events.
function transcriptMessages(history) {
  return history.slice(history[0].content === OPENER ? 1 : 0).map((m) => {
    if (m.role === "user" && /^\(.*\)$/s.test(m.content)) return { role: "bot", text: `[Event] ${m.content.slice(1, -1)}` };
    return { role: m.role === "user" ? "customer" : "bot", text: m.content };
  });
}

// A short summary for the human taking over, or null if Claude can't be reached.
async function summarize(reason, transcript) {
  try {
    const response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 400,
      system:
        "You write short internal notes for an electronics store's specialists. Plain text, 2–3 sentences, no greeting, " +
        "no markdown. State only facts from the material given. Call the customer by name or \"they\", never \"he\" or \"she\".",
      messages: [
        {
          role: "user",
          content:
            "Summarize this chat for the human specialist taking over. Say what the customer needs, what has been done so " +
            "far and anything still open. For a business buyer, include their company, role, need and timeline if known.\n\n" +
            `Reason for escalation: ${reason}\n\nTranscript:\n` +
            transcript.map((m) => `${m.role === "customer" ? "Customer" : "Assistant"}: ${m.text}`).join("\n"),
        },
      ],
      output_config: { effort: "low" },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
    return response.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim() || null;
  } catch (err) {
    console.error("Summary failed:", err.message);
    return null;
  }
}

const workspaceCustomer = (session) => ({ name: session.visitor.name || null, email: null, verified: false });

// Send the chat to the workspace. If that works, the chat is in human mode.
async function escalate(session, agent, reason, history) {
  if (session.mode === "human") return { status: "already_escalated" };
  const transcript = transcriptMessages(history);
  const summary = (await summarize(reason, transcript)) || `Customer asked for a person. Reason: ${reason}.`;
  try {
    const result = await workspace.escalate({
      conversationId: session.id,
      skill: HANDOFF_SKILLS[agent],
      priority: "normal",
      reason,
      customer: workspaceCustomer(session),
      summary,
      transcript,
      context: { sections: contextSections(session) },
    });
    session.mode = "human";
    session.human = { id: result.id, agent: result.agent || null };
    session.missedHuman = false;
    return {
      status: "escalated",
      live: true,
      message: "A specialist will join this chat. The customer stays in this window and can keep typing.",
    };
  } catch (err) {
    console.error("Agent workspace escalation failed:", err.message);
    session.missedHuman = true;
    return {
      status: "unavailable",
      live: false,
      message:
        "Live chat with a specialist isn't available right now. Say so, don't say you're connecting them, and offer to " +
        "keep helping or to try again in a few minutes.",
    };
  }
}

// Queue something for the chat page, which polls GET /api/session/:id/events.
function addEvent(session, type, agent, text) {
  session.events.push({ seq: session.events.length + 1, type, agent, text });
}

// The human is done: back to Claude. outcome: resolved | handed_back | closed (we
// only found out when the workspace refused a message).
function endHuman(session, outcome, agent, note = "") {
  const name = agent || session.human.agent || "The specialist";
  session.lastHuman = { id: session.human.id, agent: name, outcome, note };
  session.mode = "bot";
  session.human = null;
  addEvent(session, outcome, name);
}

// Pass the customer's message to the human. Returns sent | closed | failed.
async function relayToHuman(session, text) {
  const { id } = session.human;
  try {
    const result = await workspace.sendCustomerMessage(id, text);
    if (session.human?.id === id && result.agent) session.human.agent = result.agent;
    return "sent";
  } catch (err) {
    if (workspace.isClosedError(err)) {
      if (session.human?.id === id) endHuman(session, "closed");
      return "closed";
    }
    console.error("Agent workspace message failed:", err.message);
    return "failed";
  }
}

// What the workspace calls back with. Returning false answers 404.
const handoffHandlers = {
  onMessage({ conversationId, escalationId, agent, text }) {
    const session = getSession(conversationId);
    if (!session || !text || !session.human || session.human.id !== escalationId) return false;
    if (agent?.name) session.human.agent = agent.name;
    addEvent(session, "message", agent?.name || "Store specialist", String(text));
  },
  onResolve: (body) => finishHuman(body, "resolved"),
  onHandback: (body) => finishHuman(body, "handed_back"),
};

function finishHuman({ conversationId, escalationId, agent, note }, outcome) {
  const session = getSession(conversationId);
  if (!session || !escalationId) return false;
  if (session.human?.id !== escalationId) return session.lastHuman?.id === escalationId; // a repeat is fine
  endHuman(session, outcome, agent?.name, String(note ?? ""));
  return true;
}

// Extra instructions for an agent that can escalate. They're here and not in agents/*.md
// so the prompts don't mention a live handoff when the workspace is off.
function withHandoffNote(systemPrompt, session) {
  const parts = [
    "Human handoff: when the customer asks for a person, an agent or a human, call escalate_to_human right away, then say " +
      "you're connecting them with a specialist who will have the conversation so far. If you're stuck, they seem " +
      "frustrated, or they need something another team handles, offer a person first and escalate if they say yes. " +
      "Don't say you're connecting them to anyone without calling the tool.",
  ];
  if (session.lastHuman) {
    const { agent, outcome, note } = session.lastHuman;
    parts.push(
      outcome === "handed_back"
        ? `${agent} (a human specialist) was in this chat and handed it back to you with this note: "${note}"\n` +
            "Pick up where they left off without making the customer repeat anything. Your boundaries still apply."
        : `${agent} (a human specialist) was in this chat and has closed it. You're helping the customer again.`
    );
  }
  if (session.missedHuman) {
    parts.push("The customer asked for a person earlier, but live chat wasn't available. If they ask again, call escalate_to_human to retry.");
  }
  return `${systemPrompt.trimEnd()}\n\n${parts.join("\n\n")}`;
}

// ---------------------------------------------------------------------------

// Load an agent's system prompt from agents/<name>.md.
// The name is restricted to letters, numbers and dashes so nobody can
// request something like "../../secret-file".
function loadAgentPrompt(name) {
  if (!/^[a-z0-9-]+$/i.test(name)) return null;
  const file = path.join(AGENTS_DIR, `${name}.md`);
  if (!fs.existsSync(file)) return null;
  return fs.readFileSync(file, "utf8");
}

// The front-door paths the browser may send, and how we describe them to the agent.
const VISITOR_PATHS = {
  commercial: "the commercial buyer path (buying for a business)",
  personal: "the shopping-for-myself path (buying for personal use)",
};

// Accept a name only if it's letters (any language), spaces, hyphens and
// apostrophes, 40 characters max. Anything else is ignored, not an error.
function validName(name) {
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > 40) return null;
  return /^\p{L}[\p{L} '-]*$/u.test(trimmed) ? trimmed : null;
}

// Add a short note about the visitor to the end of the agent's system prompt.
function withVisitorNote(systemPrompt, visitor) {
  const name = validName(visitor?.name);
  const pathLabel = VISITOR_PATHS[visitor?.path] || null;

  const notes = [];
  if (name && pathLabel) {
    notes.push(`The visitor's name is ${name} and they chose ${pathLabel}.`);
  } else if (name) {
    notes.push(`The visitor's name is ${name}.`);
  } else if (pathLabel) {
    notes.push(`The visitor chose ${pathLabel}.`);
  }
  if (name) {
    notes.push("Greet them by name, then use it naturally now and then, like a person would, not in every message.");
  }
  // They came through the front door, but what they typed didn't look like a name.
  if (!name && pathLabel) {
    notes.push(
      visitor.declinedName === true
        ? "They chose not to give their name, so don't ask for it."
        : "We asked their name but couldn't read the answer. In your greeting, say you didn't quite catch their name and ask " +
            "for it, and save your usual opening question for your next message. When they tell you, save it with " +
            "update_shopper_profile and use it naturally. Ask only once: if they don't give it, carry on without it."
    );
  }
  if (pathLabel) {
    notes.push("They already told us this, so don't ask whether they're buying for a business or for themselves.");
  }

  return notes.length ? `${systemPrompt.trimEnd()}\n\nAbout this visitor:\n${notes.join(" ")}` : systemPrompt;
}

// Check that the history from the browser has the shape the API expects.
function isValidHistory(messages) {
  return (
    Array.isArray(messages) &&
    messages.length > 0 &&
    messages.length <= MAX_HISTORY &&
    messages.every(
      (m) =>
        (m.role === "user" || m.role === "assistant") &&
        typeof m.content === "string" &&
        m.content.length > 0 &&
        m.content.length <= 4000
    ) &&
    messages[messages.length - 1].role === "user"
  );
}

const app = express();
app.use(express.json({ limit: BODY_LIMIT }));
app.use(express.static(path.join(here, "public")));

// List the available agents (one per file in /agents).
app.get("/api/agents", (req, res) => {
  const agents = fs
    .readdirSync(AGENTS_DIR)
    .filter((f) => f.endsWith(".md"))
    .map((f) => f.replace(/\.md$/, ""));
  res.json({ agents, default: DEFAULT_AGENT });
});

if (workspace.enabled) {
  // The workspace calls these when the human agent replies, resolves or hands back.
  app.use("/api/handoff", workspace.handoffRoutes(handoffHandlers));

  // The chat page polls this while a human has the chat. ?after= is the last event it has.
  app.get("/api/session/:id/events", (req, res) => {
    const session = getSession(req.params.id);
    if (!session) return res.status(404).json({ error: "The live chat was disconnected. Send a message to carry on." });
    const after = Number(req.query.after) || 0;
    res.json({ mode: session.mode, events: session.events.filter((e) => e.seq > after) });
  });

  // The cart changed while a human has the chat: refresh what they see.
  app.post("/api/session/:id/cart", (req, res) => {
    const session = getSession(req.params.id);
    if (!session) return res.status(404).json({ error: "No such session" });
    session.cart = cartCounts(req.body?.cart);
    session.addons = cartCounts(req.body?.addons);
    if (session.mode === "human") {
      workspace
        .updateContext(session.human.id, { context: { sections: contextSections(session) } })
        .catch((err) => console.error("Agent workspace context update failed:", err.message));
    }
    res.json({ status: "ok" });
  });
}

app.post("/api/chat", async (req, res) => {
  const { messages: history, agent = DEFAULT_AGENT, visitor, cart: cartIds, addons, sessionId } = req.body || {};

  const agentPrompt = loadAgentPrompt(agent);
  if (!agentPrompt) return res.status(400).json({ error: `Unknown agent: ${agent}` });
  if (!isValidHistory(history)) return res.status(400).json({ error: "Invalid message history." });

  // A missing or forgotten session (first message, server restart) gets a new one.
  let session = null;
  if (workspace.enabled) {
    session = getSession(sessionId) || newSession();
    session.visitor = { name: validName(visitor?.name), path: Object.hasOwn(VISITOR_PATHS, visitor?.path) ? visitor.path : null };
    session.cart = cartCounts(cartIds);
    session.addons = cartCounts(addons);
    // Count the conversation once the customer says something, not when the page opens.
    if (!session.counted && (history.length > 1 || history[0].content !== OPENER)) {
      session.counted = true;
      workspace.reportConversation(session.id);
    }
    // A human has this chat: pass the message on instead of calling Claude.
    if (session.mode === "human") {
      const relay = await relayToHuman(session, history.at(-1).content);
      if (relay === "failed") return res.status(502).json({ error: "Your message didn't reach the specialist. Please try again." });
      if (relay === "sent") return res.json({ relayed: true, sessionId: session.id });
      // "closed": the human chat is over, so the agent answers below
    }
  }

  const settings = AGENT_SETTINGS[agent] || DEFAULT_SETTINGS;
  const tools = canEscalate(agent) ? [...(settings.tools || []), ESCALATE_TOOL] : settings.tools;
  const cart = cartCounts(cartIds); // { id: count }; remove_from_cart updates it as it goes
  let systemPrompt = withVisitorNote(agentPrompt, visitor);
  if (settings.cart) systemPrompt += `\n\n${cartNote(cart)}`;
  if (canEscalate(agent)) systemPrompt = withHandoffNote(systemPrompt, session);
  // Copy the browser's history; tool calls and results get appended to this copy.
  const messages = history.map((m) => ({ role: m.role, content: m.content }));
  const cards = [];
  const profile = {}; // shopper-profile fields Claude saved during this message
  const removals = {}; // { id: quantity } Claude removed from the cart during this message
  // Everything the browser gets back, apart from the reply text.
  let escalation = null; // "live" = a human is joining, "offline" = the workspace is down
  const extras = () => ({
    products: cards,
    profile_updates: profile,
    cart_removals: removals,
    ...(session && { sessionId: session.id, escalation }),
  });
  // Keep the session in step with what the tools just did, so a human sees the latest.
  const updateSession = () => {
    Object.assign(session.profile, profile);
    if (profile.name) session.visitor.name = profile.name;
    session.cart = { ...cart };
    for (const card of cards) session.recommended.add(card.id);
  };

  try {
    // The tool-use loop: ask Claude; if it wants tools, run them, send the
    // results back, and ask again — until it answers with plain text.
    for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
      const response = await client.beta.messages.create({
        model: MODEL,
        max_tokens: 4000,
        system: systemPrompt,
        messages,
        ...(tools && { tools }),
        output_config: { effort: settings.effort },
        // If Claude declines a message for safety reasons, let the API retry it
        // on a suitable fallback model automatically.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
      });

      if (response.stop_reason === "refusal") {
        return res.json({
          reply: "Sorry, I can't help with that. Is there something else I can do for you?",
          ...extras(),
          products: [],
        });
      }

      if (response.stop_reason !== "tool_use") {
        // Final answer: keep only the text blocks.
        const reply = response.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("")
          .trim();
        return res.json({ reply: reply || "Here's what I found.", ...extras() });
      }

      // Claude asked for tools. Add its turn to the conversation unchanged,
      // run every tool it asked for, and send all results back in one message.
      messages.push({ role: "assistant", content: response.content });
      const toolResults = [];
      for (const block of response.content.filter((b) => b.type === "tool_use")) {
        let result;
        if (block.name === ESCALATE_TOOL.name && canEscalate(agent)) {
          const reason = String(block.input?.reason || "Customer asked for a person").slice(0, 200);
          const outcome = await escalate(session, agent, reason, history);
          if (outcome.live !== undefined) escalation = outcome.live ? "live" : "offline";
          result = { content: JSON.stringify(outcome) };
        } else {
          result = runTool(block.name, block.input, { cards, profile, cart, removals });
          if (session) updateSession();
        }
        console.log(`[${agent}] tool ${block.name}`, JSON.stringify(block.input));
        toolResults.push({ type: "tool_result", tool_use_id: block.id, ...result });
      }
      messages.push({ role: "user", content: toolResults });
    }

    console.error(`[${agent}] stopped after ${MAX_TOOL_ROUNDS} tool rounds`);
    res.json({ reply: "Sorry, I got a bit tangled up there. Could you rephrase that?", ...extras() });
  } catch (err) {
    // The chat already went to a human, so the page has to know even if Claude failed after that.
    if (escalation === "live") {
      console.error("Claude failed after escalating:", err.message);
      return res.json({ reply: "I'm connecting you with a specialist now.", ...extras() });
    }
    // Log details on the server only; don't leak internals to the browser.
    if (err instanceof Anthropic.AuthenticationError) {
      console.error("Authentication failed: check ANTHROPIC_API_KEY in .env");
    } else if (err instanceof Anthropic.RateLimitError) {
      console.error("Rate limited by the Anthropic API.");
      return res.status(429).json({ error: "Too many requests. Please wait a moment and try again." });
    } else if (err instanceof Anthropic.APIError) {
      console.error(`Anthropic API error ${err.status}:`, err.message);
    } else {
      console.error("Unexpected error:", err);
    }
    res.status(500).json({ error: "Something went wrong talking to the agent." });
  }
});

const server = app.listen(PORT);
server.on("listening", () => {
  console.log(`Chat demo running at http://localhost:${PORT}`);
  if (workspace.enabled) {
    workspace.register({
      botId: "retail",
      name: "Retail bot",
      brand: "Z.Electronics",
      color: "#2563eb",
      callbackUrl: `http://localhost:${PORT}/api/handoff`,
      skills: Object.values(HANDOFF_SKILLS),
    });
  }
});
server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(
      `Port ${PORT} is already in use (probably another copy of this server).\n` +
        `Stop it first, or pick another port, e.g.  PORT=${Number(PORT) + 1} npm start`
    );
  } else {
    console.error("Server failed to start:", err.message);
  }
  process.exit(1);
});
