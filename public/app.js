// app.js — runs in the visitor's browser. It never sees the API key;
// it only talks to our own server at /api/chat.
//
// The chat has two stages:
//   1. The "front door": a few scripted questions (name, then which path).
//      No AI is involved here; it's all in this file.
//   2. The agent conversation: messages go to /api/chat and the agent replies.
//      If a human agent takes over, their messages are polled from /api/session/:id/events.

// Display names for the header. (Keep in sync with the names in each agent's prompt.)
const AGENT_NAMES = {
  "sales-leadgen": "Zoltan",
  "product-advisor": "Nova",
};

// The two front-door choices: button label, which agent, and the path id sent to the server.
const PATHS = [
  { label: "Commercial buyer", agent: "sales-leadgen", path: "commercial" },
  { label: "Shopping for myself", agent: "product-advisor", path: "personal" },
];

// The behind-the-scenes panel is only for the product advisor.
const PANEL_AGENT = "product-advisor";

// Shopper-profile fields (same names the server's update_shopper_profile tool uses) and their labels.
const PROFILE_FIELDS = [
  ["room", "Room"],
  ["lighting", "Lighting"],
  ["main_use", "Main use"],
  ["budget", "Budget"],
  ["setup", "Setup"],
  ["current_sound", "Current sound"],
  ["viewing_distance", "Viewing distance"],
  ["notes", "Notes"],
];

// Categories that count as add-ons when added after a TV is already in the cart.
const ADDON_CATEGORIES = new Set(["soundbar", "mount", "cable", "streaming"]);

const POLL_MS = 2000; // how often to check for messages from a human agent

// Hidden messages that tell the AI agent what a human agent said and did.
const agentSaidNote = (e) => `(${e.agent}, a store specialist, said: ${e.text.slice(0, 3800)})`;
const agentLeftNote = (e) =>
  e.type === "handed_back" ? `(${e.agent} handed the chat back to you.)` : `(${e.agent} closed the live chat.)`;

// Shortcut: /?agent=product-advisor skips the front door.
const URL_AGENT = new URLSearchParams(location.search).get("agent");

const messagesEl = document.getElementById("messages");
const form = document.getElementById("chat-form");
const input = document.getElementById("chat-input");
const sendBtn = document.getElementById("send-btn");
const cartEl = document.getElementById("cart");
const cartCountEl = document.getElementById("cart-count");
const nameEl = document.getElementById("agent-name");
const avatarEl = document.getElementById("agent-avatar");
const statusEl = document.getElementById("agent-status");
const panelEl = document.getElementById("panel");
const profileEl = document.getElementById("profile");
const cartListEl = document.getElementById("cart-list");
const cartTotalEl = document.getElementById("cart-total");
const addonLineEl = document.getElementById("addon-line");
const btsToggleEl = document.getElementById("bts-toggle");
const btsCheckbox = document.getElementById("bts-checkbox");

// ---- Conversation state (all reset by "Start over") ----
let stage = "name"; // "name" → "path" → "agent"
let agent = null; // which agent we're talking to, once routed
let visitor = { name: null, path: null };
let history = []; // the agent conversation, sent to the server each time
let cart = []; // items added, in order: { id, name, price, category, addedAfterTv, role }
let profile = {}; // shopper-profile fields Nova has saved so far
let conversationId = 0; // bumps on Start over so late replies from an old chat are ignored
let sessionId = null; // from the server, only when the agent workspace is on
let live = false; // true while a human agent has the chat
let lastEvent = 0; // the last human agent event we've shown
let sending = false; // a message is on its way to the server
let pollTimer = null;

// ---------------------------------------------------------------------------
// Small UI helpers
// ---------------------------------------------------------------------------

function scrollToBottom() {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

// Make an element with a class and text. Text is always inserted as text,
// never as HTML, so nothing typed by anyone can inject HTML into the page.
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function addBubble(text, kind) {
  const div = el("div", `bubble ${kind}`, text);
  messagesEl.appendChild(div);
  scrollToBottom();
  return div;
}

function showTyping() {
  const div = el("div", "bubble assistant typing");
  div.innerHTML = "<span></span><span></span><span></span>";
  messagesEl.appendChild(div);
  scrollToBottom();
  return div;
}

function setHeader(name, status) {
  nameEl.textContent = name;
  avatarEl.textContent = name[0];
  statusEl.textContent = status;
}

// Turn the text box on or off. `placeholder` explains why it's off.
function setInputEnabled(enabled, placeholder = "Type a message…") {
  input.disabled = !enabled;
  sendBtn.disabled = !enabled;
  input.placeholder = placeholder;
  if (enabled) input.focus();
}

// ---------------------------------------------------------------------------
// Front door
// ---------------------------------------------------------------------------

// Words that tell us the visitor answered with something other than a name.
const NOT_NAME_WORDS = new Set([
  "no", "nope", "nah", "not", "thanks", "thank", "you", "skip", "pass", "rather",
  "hi", "hello", "hey", "yes", "yeah", "ok", "okay", "sure", "none", "nothing",
  "anonymous", "later", "why", "what", "just", "looking", "want", "need", "help",
  "the", "and", "for", "with", "buy", "buying", "shopping",
]);

// Clean up what the visitor typed and return a name, or null if it isn't clearly one.
function cleanName(raw) {
  let s = raw
    .trim()
    .replace(/[’‘"]/g, "'") // curly apostrophes and " typos → plain (O’Brien → O'Brien, i"m → i'm)
    .replace(/^'+|'+$/g, "") // quotes around the whole answer ("Jim" → Jim)
    .replace(/\s+/g, " "); // collapse repeated spaces

  // Accept friendly answers like "Hi, I'm Sam", "my name is Sam" or "Sam here, thanks!".
  s = s.replace(/^(hi|hey|hello|hiya|howdy)\b[\s,!.]*/i, ""); // leading greeting
  s = s.replace(/^(my name is|my name's|name's|name is|i am|i'm|im|it's|its|this is|call me)\s+/i, "");
  s = s.split(/[,.!?;]/)[0].trim(); // keep only the part before any punctuation
  s = s.replace(/\s+here$/i, ""); // "Sam here"
  s = s.slice(0, 40).trim();

  if (!s) return null;
  // Letters (any language), spaces, hyphens and apostrophes; must start with a letter.
  if (!/^\p{L}[\p{L} '-]*$/u.test(s)) return null;
  const words = s.toLowerCase().split(" ");
  if (words.length > 3) return null; // a sentence, not a name
  if (words.some((w) => NOT_NAME_WORDS.has(w))) return null;

  return s[0].toUpperCase() + s.slice(1);
}

// "No thanks", "I'd rather not say": they chose not to give a name, so the agent won't ask again.
const DECLINED_NAME = /\b(no|nope|nah|none|skip|pass|anonymous|rather not|prefer not|not telling)\b/i;

function startFrontDoor() {
  stage = "name";
  setHeader("Welcome", "We usually reply instantly");
  addBubble("Hi! Welcome. What's your name?", "assistant");
  setInputEnabled(true, "Type your name…");
}

function handleNameAnswer(text) {
  visitor.name = cleanName(text);
  visitor.declinedName = !visitor.name && DECLINED_NAME.test(text);
  const greeting = visitor.name ? `Nice to meet you, ${visitor.name}!` : "Thanks!";
  addBubble(`${greeting} Are you a commercial buyer, or shopping for yourself?`, "assistant");
  showPathButtons();
}

function showPathButtons() {
  stage = "path";
  setInputEnabled(false, "Choose an option above");

  const wrap = el("div", "quick-replies");
  for (const choice of PATHS) {
    const btn = el("button", "quick-reply", choice.label);
    btn.type = "button";
    btn.addEventListener("click", () => {
      wrap.remove(); // hide the buttons
      addBubble(choice.label, "user"); // show the choice as the visitor's own message
      visitor.path = choice.path;
      startAgent(choice.agent);
    });
    wrap.append(btn);
  }
  messagesEl.appendChild(wrap);
  scrollToBottom();
}

// ---------------------------------------------------------------------------
// Agent conversation
// ---------------------------------------------------------------------------

function startAgent(agentId) {
  stage = "agent";
  agent = agentId;
  setHeader(AGENT_NAMES[agent] || "Assistant", "AI assistant · online");
  renderPanel();
  // The API needs a user message to start, so we send a hidden one;
  // the agent replies with its greeting.
  history.push({ role: "user", content: "Hi!" });
  sendToAgent();
}

// Pick one or two headline specs for each kind of product.
function keySpecs(p) {
  const s = p.specs || {};
  switch (p.category) {
    case "tv":
      return [`${s.screen_in}" ${s.panel}`, `${s.refresh_hz}Hz`];
    case "streaming":
      return [s.resolution, s.voice_remote ? "Voice remote" : null];
    case "soundbar":
      return [`${s.channels} channel`, s.dolby_atmos ? "Dolby Atmos" : null];
    case "mount":
      return [`${s.type} mount`, s.tv_size_in ? `Fits ${s.tv_size_in[0]}–${s.tv_size_in[1]}" TVs` : null];
    case "cable":
      return [`HDMI ${s.hdmi_version}`, s.length_ft ? `${s.length_ft} ft` : null];
    default:
      return [];
  }
}

// Work out each cart item's role:
//   main:  the first TV still in the cart
//   addon: a soundbar, mount, cable or streaming device that was added while a TV
//          was already in the cart, as long as there's still a TV in the cart
function assignRoles() {
  const hasTv = cart.some((item) => item.category === "tv");
  let mainFound = false;
  for (const item of cart) {
    item.role = null;
    if (item.category === "tv" && !mainFound) {
      item.role = "main";
      mainFound = true;
    } else if (hasTv && item.addedAfterTv && ADDON_CATEGORIES.has(item.category)) {
      item.role = "addon";
    }
  }
}

// Update the header cart counter with a little "bump".
function updateCartCount() {
  cartCountEl.textContent = cart.length;
  cartEl.classList.remove("bump");
  void cartEl.offsetWidth; // restart the animation
  cartEl.classList.add("bump");
  if (live) sendCart();
}

function addToCart(button, product) {
  cart.push({
    id: product.id,
    name: product.name,
    price: product.price,
    category: product.category,
    addedAfterTv: cart.some((item) => item.category === "tv"),
  });
  assignRoles();
  renderCart(cart.length - 1);
  updateCartCount();
  button.textContent = "Added ✓";
  setTimeout(() => (button.textContent = "Add to cart"), 1200);
}

// Render product cards under the agent's message. All values come from the
// catalog (via the server).
function addProductCards(products) {
  if (!products || products.length === 0) return;
  cartEl.hidden = false;

  const wrap = el("div", "cards");
  for (const p of products) {
    const card = el("div", "card");
    card.append(el("div", "card-brand", p.brand), el("div", "card-name", p.name));

    const specs = keySpecs(p).filter(Boolean).join(" · ");
    if (specs) card.append(el("div", "card-specs", specs));

    const row = el("div", "card-row");
    row.append(
      el("span", "card-price", `$${p.price.toLocaleString()}`),
      el("span", "card-rating", `★ ${p.rating.toFixed(1)}`),
      el("span", p.in_stock ? "badge in" : "badge out", p.in_stock ? "In stock" : "Out of stock")
    );
    card.append(row);

    const btn = el("button", "add-btn", p.in_stock ? "Add to cart" : "Unavailable");
    btn.type = "button";
    btn.disabled = !p.in_stock;
    btn.addEventListener("click", () => addToCart(btn, p));
    card.append(btn);

    wrap.append(card);
  }
  messagesEl.appendChild(wrap);
  scrollToBottom();
}

// The cart as lists of product ids: everything, and just the add-ons.
const cartIds = () => ({
  cart: cart.map((item) => item.id),
  addons: cart.filter((item) => item.role === "addon").map((item) => item.id),
});

async function sendToAgent() {
  const myConversation = conversationId;
  sending = true;
  setInputEnabled(false);
  const typing = live ? el("div") : showTyping(); // a person doesn't answer instantly
  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // The cart goes along so the agent knows what's in it.
      body: JSON.stringify({ agent, visitor, messages: history, ...cartIds(), ...(sessionId && { sessionId }) }),
    });
    const data = await res.json();
    if (myConversation !== conversationId) return; // visitor clicked Start over meanwhile
    typing.remove();

    if (!res.ok) throw new Error(data.error || "Request failed");

    if (data.relayed) return; // a human has the chat; their reply comes through polling
    // The AI agent answered, so the human has left. Show what they did before the reply.
    if (live) await pollEvents(true);
    if (myConversation !== conversationId) return;
    if (data.sessionId && data.sessionId !== sessionId) {
      sessionId = data.sessionId; // first message, or the server restarted
      lastEvent = 0;
    }

    history.push({ role: "assistant", content: data.reply });
    addBubble(data.reply, "assistant");
    addProductCards(data.products);
    applyProfileUpdates(data.profile_updates);
    applyCartRemovals(data.cart_removals);
    if (data.escalation === "live") {
      addBubble("Connecting you to a specialist…", "system");
      startLive();
    } else if (data.escalation === "offline") {
      addBubble("Live chat isn't available right now", "system");
    }
  } catch (err) {
    if (myConversation !== conversationId) return;
    typing.remove();
    history.pop(); // drop the message that failed so the visitor can resend it
    addBubble(`⚠️ ${err.message}`, "error");
  } finally {
    if (myConversation === conversationId) {
      sending = false;
      setInputEnabled(true);
    }
  }
}

// ---------------------------------------------------------------------------
// Live chat with a human agent. The server relays what we send; their replies
// are picked up here. Polling only runs while a human has the chat.
// ---------------------------------------------------------------------------

function startLive() {
  live = true;
  clearTimeout(pollTimer);
  pollTimer = setTimeout(pollLoop, POLL_MS);
}

function stopLive() {
  live = false;
  clearTimeout(pollTimer);
}

async function pollLoop() {
  const myConversation = conversationId;
  await pollEvents();
  if (live && myConversation === conversationId) pollTimer = setTimeout(pollLoop, POLL_MS);
}

// answered: the AI agent has already replied to the visitor's latest message.
async function pollEvents(answered = false) {
  const myConversation = conversationId;
  let res, data;
  try {
    res = await fetch(`/api/session/${sessionId}/events?after=${lastEvent}`);
    data = await res.json();
  } catch {
    return; // connection blip: the next poll tries again
  }
  // While a message is on its way, leave this for the next poll so the history stays in order.
  if (myConversation !== conversationId || !live || (sending && !answered)) return;
  if (!res.ok) {
    stopLive();
    addBubble(answered ? "The live chat has ended" : `⚠️ ${data.error}`, answered ? "system" : "error");
    return;
  }

  let handedBack = false;
  for (const event of data.events) {
    if (event.seq <= lastEvent) continue;
    lastEvent = event.seq;
    if (event.type === "message") {
      addAgentBubble(event);
      history.push({ role: "user", content: agentSaidNote(event) });
      continue;
    }
    const text = {
      resolved: `${event.agent} has closed this chat`,
      handed_back: `${event.agent} handed you back to ${AGENT_NAMES[agent] || "the assistant"}`,
      closed: "The live chat has ended",
    }[event.type];
    addBubble(text, "system");
    history.push({ role: "user", content: agentLeftNote(event) });
    handedBack = event.type === "handed_back";
  }

  if (data.mode !== "human") stopLive();
  if (handedBack && !live && !answered) sendToAgent(); // the AI agent picks up where the human left off
}

function addAgentBubble({ agent: name, text }) {
  const bubble = addBubble("", "human");
  bubble.append(el("div", "human-name", name), el("div", null, text));
  scrollToBottom();
}

// The cart changed while a human has the chat, so update what they see.
function sendCart() {
  fetch(`/api/session/${sessionId}/cart`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(cartIds()),
  }).catch(() => {}); // the next message sends the cart anyway
}

// ---------------------------------------------------------------------------
// Behind-the-scenes panel: Shopper Profile + Cart
// ---------------------------------------------------------------------------

function money(n) {
  return "$" + n.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

// Briefly highlight an element with a soft background flash.
function flash(node) {
  node.classList.remove("flash");
  void node.offsetWidth; // restart the animation if it's already running
  node.classList.add("flash");
}

// Show the panel (and its header toggle) only while the product advisor is active.
function renderPanel() {
  const isAdvisor = agent === PANEL_AGENT;
  btsToggleEl.hidden = !isAdvisor;
  panelEl.hidden = !(isAdvisor && btsCheckbox.checked);
  if (isAdvisor) renderProfile();
}

// Redraw every profile row. `changed` lists the fields to flash.
function renderProfile(changed = []) {
  const rows = [["name", "Name", visitor.name], ...PROFILE_FIELDS.map(([key, label]) => [key, label, profile[key]])];
  profileEl.replaceChildren();
  for (const [key, label, value] of rows) {
    const row = el("div", "profile-row");
    row.append(el("dt", null, label), el("dd", value ? null : "empty", value || "—"));
    profileEl.append(row);
    if (changed.includes(key)) flash(row);
  }
}

// Merge the fields Nova saved this turn; flash the ones that are new or different.
function applyProfileUpdates(updates) {
  if (!updates || typeof updates !== "object") return;
  const changed = [];
  // A name Nova picked up in conversation (e.g. the front door was skipped).
  // It also goes back to the server with later messages.
  if (typeof updates.name === "string" && updates.name && updates.name !== visitor.name) {
    visitor.name = updates.name;
    changed.push("name");
  }
  for (const [key] of PROFILE_FIELDS) {
    const value = updates[key];
    if (typeof value === "string" && value && profile[key] !== value) {
      profile[key] = value;
      changed.push(key);
    }
  }
  if (changed.length) renderProfile(changed);
}

// The × button on a cart line: remove that one item. Nova sees the updated cart with the next message.
function removeCartItem(index) {
  cart.splice(index, 1);
  assignRoles();
  renderCart();
  flash(cartTotalEl.parentElement);
  updateCartCount();
}

// Take out the items Nova removed: { id: quantity }. The most recently added copies go first.
function applyCartRemovals(removals) {
  if (!removals || typeof removals !== "object") return;
  let removedAny = false;
  for (const [id, qty] of Object.entries(removals)) {
    for (let n = 0; n < qty; n++) {
      const i = cart.findLastIndex((item) => item.id === id);
      if (i === -1) break;
      cart.splice(i, 1);
      removedAny = true;
    }
  }
  if (!removedAny) return;
  assignRoles();
  renderCart();
  flash(cartTotalEl.parentElement); // highlight the new total
  updateCartCount();
}

// Redraw the cart list, total and add-on line. `newIndex` is the item to flash.
function renderCart(newIndex = -1) {
  cartListEl.replaceChildren();
  if (cart.length === 0) {
    cartListEl.append(el("li", "cart-empty", "Nothing added yet."));
  }
  cart.forEach((item, i) => {
    const li = el("li", "cart-item");
    const name = el("span", "cart-item-name", item.name);
    if (item.role === "main") name.append(el("span", "tag main", "main"));
    if (item.role === "addon") name.append(el("span", "tag addon", "add-on"));
    const remove = el("button", "cart-remove", "×");
    remove.type = "button";
    remove.title = `Remove ${item.name}`;
    remove.setAttribute("aria-label", `Remove ${item.name}`);
    remove.addEventListener("click", () => removeCartItem(i));
    li.append(name, el("span", "cart-item-price", money(item.price)), remove);
    cartListEl.append(li);
    if (i === newIndex) flash(li);
  });

  const total = cart.reduce((sum, item) => sum + item.price, 0);
  const addons = cart.filter((item) => item.role === "addon").reduce((sum, item) => sum + item.price, 0);
  const pct = total > 0 ? Math.round((addons / total) * 100) : 0;
  cartTotalEl.textContent = money(total);
  addonLineEl.textContent = `Add-ons: +${money(addons)} (${pct}% of order)`;
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

form.addEventListener("submit", (event) => {
  event.preventDefault(); // stop the page from reloading
  const text = input.value.trim();
  if (!text) return;
  addBubble(text, "user");
  input.value = "";

  if (stage === "name") {
    handleNameAnswer(text);
  } else if (stage === "agent") {
    history.push({ role: "user", content: text });
    sendToAgent();
  }
});

// "Start over": clear the chat, name and cart, and go back to the first question.
document.getElementById("start-over").addEventListener("click", () => {
  conversationId++;
  stopLive();
  sessionId = null;
  lastEvent = 0;
  sending = false;
  agent = null;
  visitor = { name: null, path: null };
  history = [];
  cart = [];
  profile = {};
  cartCountEl.textContent = "0";
  cartEl.hidden = true;
  renderProfile();
  renderCart();
  renderPanel(); // hides the panel until Nova is active again
  messagesEl.replaceChildren();
  // Drop any ?agent= shortcut from the address bar so a refresh also starts fresh.
  if (URL_AGENT) window.history.replaceState(null, "", location.pathname);
  startFrontDoor();
});

// "Behind the scenes" toggle: show or hide the panel. It stays as set across Start over.
btsCheckbox.addEventListener("change", renderPanel);

renderProfile();
renderCart();

// On page load: the ?agent= shortcut goes straight to that agent; otherwise the front door.
if (URL_AGENT) {
  startAgent(URL_AGENT);
} else {
  startFrontDoor();
}
