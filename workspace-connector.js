// workspace-connector.js — connects a bot to the Agent Workspace (human handoff).
// Nothing in here is about banking, so the same file can be dropped into any bot.
//   register(profile)              tell the workspace this bot exists (on startup)
//   reportConversation(id)         count a new bot conversation (for the containment rate)
//   escalate(payload)              send a chat to a human → { id, status, agent }
//   sendCustomerMessage(id, text)  pass on what the customer typed
//   updateContext(id, payload)     refresh the agent's context panel
//   handoffRoutes(handlers)        the /api/handoff routes the workspace calls back
//
// Needs WORKSPACE_URL and WORKSPACE_BOT_KEY in .env. If either is blank, `enabled`
// is false and the bot should behave as if this file didn't exist.

import crypto from "node:crypto";
import express from "express";

const URL_BASE = (process.env.WORKSPACE_URL || "").trim().replace(/\/+$/, "");
const BOT_KEY = (process.env.WORKSPACE_BOT_KEY || "").trim();
const TIMEOUT_MS = 5000;
const REGISTER_RETRY_MS = 30 * 1000;

export const enabled = Boolean(URL_BASE && BOT_KEY);
if (URL_BASE && !BOT_KEY) console.warn("WORKSPACE_URL is set but WORKSPACE_BOT_KEY is blank, so the agent workspace is off.");

// Errors carry the HTTP status, or no status if the workspace couldn't be reached.
async function call(method, path, body) {
  let res;
  try {
    res = await fetch(URL_BASE + path, {
      method,
      headers: { "Content-Type": "application/json", "X-Bot-Key": BOT_KEY },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`can't reach ${URL_BASE} (${err.cause?.code || err.message})`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
  return data;
}

// ---------------------------------------------------------------------------
// Bot → workspace
// ---------------------------------------------------------------------------
let profile = null; // { botId, name, brand, color, callbackUrl, skills }

const sendProfile = () => call("POST", "/api/bots/register", profile);

// Keeps trying in the background, so it doesn't matter which app starts first.
export async function register(botProfile) {
  profile = botProfile;
  for (let attempt = 1; ; attempt++) {
    try {
      const { unknownSkills } = await sendProfile();
      console.log(`Agent workspace: registered as ${profile.botId} at ${URL_BASE}`);
      sendReports(); // anything that came in before the workspace was up
      if (unknownSkills?.length) console.warn(`Agent workspace doesn't know these skills: ${unknownSkills.join(", ")}`);
      return;
    } catch (err) {
      if (attempt === 1) console.warn(`Agent workspace: not registered yet, will keep trying. ${err.message}`);
      await new Promise((resolve) => setTimeout(resolve, REGISTER_RETRY_MS).unref());
    }
  }
}

// Tell the workspace a customer started talking to the bot, so Reports can work out how many
// never needed a person. Use the same id if it escalates. Runs in the background and never
// throws. If the workspace is down, the report waits and goes out with the next one.
const unsent = [];
let sendingReports = false;

export function reportConversation(conversationId) {
  if (!enabled) return;
  unsent.push({ conversationId, startedAt: new Date().toISOString() });
  if (unsent.length > 1000) unsent.shift();
  sendReports();
}

async function sendReports() {
  if (sendingReports) return;
  sendingReports = true;
  while (unsent.length) {
    const report = unsent[0];
    try {
      await call("POST", "/api/bot-conversations", report);
    } catch (err) {
      console.warn(`Agent workspace: conversation not reported. ${err.message}`);
      if (!err.status || err.status >= 500) break; // down: keep it for next time
    }
    if (unsent[0] === report) unsent.shift();
  }
  sendingReports = false;
}

export async function escalate(payload) {
  const send = () => call("POST", "/api/escalations", { botId: profile.botId, ...payload });
  try {
    return await send();
  } catch (err) {
    if (err.status !== 409) throw err;
    await sendProfile(); // 409: the workspace was reset and doesn't know us any more
    return send();
  }
}

export const sendCustomerMessage = (id, text) => call("POST", `/api/conversations/${id}/messages`, { text });
export const updateContext = (id, payload) => call("PUT", `/api/escalations/${id}/context`, payload);

// The workspace says the chat is closed (409) or it doesn't have it (404).
export const isClosedError = (err) => err.status === 409 || err.status === 404;

// ---------------------------------------------------------------------------
// Workspace → bot. Mount at the callbackUrl: app.use("/api/handoff", handoffRoutes({ ... }))
// Each handler gets the request body and returns false if it doesn't have that chat.
// ---------------------------------------------------------------------------
const hash = (value) => crypto.createHash("sha256").update(value).digest();

export function handoffRoutes({ onMessage, onResolve, onHandback }) {
  const router = express.Router();
  // The workspace sends our own key back, which proves the call came from it.
  router.use((req, res, next) => {
    if (!crypto.timingSafeEqual(hash(req.get("X-Bot-Key") || ""), hash(BOT_KEY))) {
      return res.status(401).json({ error: "Bad key" });
    }
    next();
  });
  const route = (path, handler) =>
    router.post(path, (req, res) => {
      if (handler(req.body ?? {}) === false) return res.status(404).json({ error: "No such open chat" });
      res.json({ status: "ok" });
    });
  route("/messages", onMessage);
  route("/resolve", onResolve);
  route("/handback", onHandback);
  return router;
}
