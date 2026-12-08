# retail-agent
# AI Web Messaging Agents — Lead Gen & Guided Selling Demo

A working prototype of AI agents in a web messaging window, built to show how
conversational AI turns website visitors into qualified leads and higher-value orders.


![Chat window with live shopper profile panel](docs/chat-agent-screenshot.png)

## What it demonstrates

- **Front-door routing** — asks the visitor's name, then routes commercial buyers and
  consumers to the right agent. The agent greets them by name and uses it naturally.
- **B2B lead qualification (Zoltan)** — an SDR agent that qualifies bulk electronics buyers
  on company, role, need and timeline, then offers to book a meeting with an account executive.
- **Guided selling (Nova)** — a consumer product advisor that asks about room, viewing,
  budget and setup, then recommends TVs from a real product catalog via tool use.
  It never invents products, prices or stock.
- **Contextual cross-sell** — suggests only the add-ons that fit (soundbar, wall mount,
  HDMI cable, streaming device) based on what the shopper said.
- **Live "behind the scenes" panel** — shows the shopper profile filling in as the
  conversation happens, plus the cart and add-on revenue as a share of the order.

## How it works

```mermaid
flowchart LR
    A[Browser chat window] -->|messages| B[Node.js / Express server]
    B -->|system prompt + history + tools| C[Claude API]
    C -->|tool calls| B
    B -->|search| D[(Product catalog)]
    B -->|reply, product cards, profile updates| A
```

Each agent is a plain-English prompt file. Products live in a separate data file.
The server handles the API calls and tools. That separation means:

- Conversation designers can create or tune agents without touching code.
- Swapping the catalog and prompt re-targets the demo to a new brand or vertical.
- The API key stays on the server and out of source control.

## Human agent handoff

Optional. When a visitor asks for a person, Zoltan or Nova can send the chat to a separate Agent
Workspace app, where a human agent picks it up with a summary and the transcript already on screen.

The workspace has its own repo: [agent-workspace](https://github.com/jim-hayes-411/agent-workspace).

- **Routing:** Zoltan's chats go to the `retail.sales` queue and Nova's to `retail.support`.
- **Context:** the human sees the shopper profile, the cart with add-on revenue, and the products
  recommended so far. The cart stays up to date while they chat.
- **Live chat:** the visitor stays in the same window. The server relays messages instead of calling
  Claude, and the page polls for replies every 2 seconds (production would use websockets).
- **Hand back or resolve:** the human hands the chat back with a note and the AI agent carries on
  from there, or closes it.
- **Containment:** each conversation is reported to the workspace once the visitor sends a message,
  so its Reports page can show how many never needed a person. Only a random id and the start time are sent.
- **Workspace down:** the agent says live chat isn't available and tries again the next time the visitor asks.

To switch it on, set `WORKSPACE_URL` (e.g. `http://localhost:3100`) and `WORKSPACE_BOT_KEY` (retail's
key from the workspace's `BOT_KEYS`) in `.env`, then restart. If either is blank, it's off and the
demo works as it does without a workspace. Sessions are kept in memory, so a restart ends any live chat.

## Project structure

```
agents/          Agent prompts (one file per agent)
data/            Sample product catalog (fictional brands)
public/          Chat window UI
server.js        Server, Claude API calls, tool handling
workspace-connector.js  Agent Workspace client and /api/handoff routes (no retail code)
```

## How I built it

I designed the agents, conversation flows and cross-sell logic, drawing on 10 years
of designing customer journeys for enterprise messaging. I directed the build with
**Claude Code** and ran repeated QA passes to tune agent behavior.

**Stack:** Node.js, Express, Anthropic Claude API (tool use), vanilla HTML/CSS/JS

## Run it locally

1. Clone the repo and run `npm install`
2. Copy `.env.example` to `.env` and add your Anthropic API key
3. Run `npm start` and open http://localhost:3000

## Roadmap

- HubSpot CRM integration: create contacts and deals, book meetings
- Agent-to-agent handoff with conversation context
- Voice channel version of the lead-gen agent

*All brands, products and prices are fictional sample data.*
