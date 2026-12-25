# Architecture

Twiggy Genie is one Node process (a modular monolith) on PostgreSQL. It serves the commerce API, the remote MCP endpoint and the web app from a single origin.

```mermaid
flowchart TB
  subgraph Clients
    WEB[Genie web app<br/>React]
    EXT[Claude Desktop, Cursor,<br/>any MCP client]
    API[API clients and evals]
  end
  subgraph Server[Node process]
    HTTP[HTTP API<br/>src/http/app.ts]
    GENIE[Genie agent<br/>src/agent]
    MCP["/mcp, Streamable HTTP<br/>src/mcp"]
    SVC[Services: auth, catalog, cart, orders<br/>src/services]
    GUARD[Guard and policy<br/>src/services/guard.ts]
    DOM[Domain rules: diet, allergens, pricing,<br/>ETA, hours, lifecycle<br/>src/domain]
    SIM[Order simulator<br/>every 2 s]
  end
  LLM[Claude API<br/>optional]
  DB[(PostgreSQL)]
  WEB -->|cookie| HTTP
  API -->|bearer| HTTP
  EXT -->|bearer| MCP
  HTTP --> GENIE
  GENIE -->|MCP client over HTTP,<br/>the user's own token| MCP
  GENIE <--> LLM
  HTTP --> SVC
  MCP --> SVC
  SVC --> GUARD --> DOM
  SVC --> DB
  SIM --> DB
```

## Why it is shaped this way

- **One guard.** `dishIssues` and `evaluateCart` decide what is allowed. Search, cart, preview and placement all call them, so the web app, Genie and outside MCP clients cannot get different answers.
- **Genie has no private access.** It connects to `/mcp` as an ordinary MCP client with the user's token. Anything it can do, an outside client can do, and the other way round.
- **The model proposes, code decides.** Diet, allergies, budget, confirmation and ownership are checked in the services. Genie adds a second gate in `src/agent/session.ts` that ties `place_order` to what the user typed.
- **Plain SQL, not an ORM.** Placement depends on exact row locks, which are easier to see and test in SQL.
- **Stateless MCP.** Each request builds a server bound to one user, so nothing can leak between users and any instance can answer.

## Data model

Migrations are in `migrations/` and run at start-up under an advisory lock.

| Area      | Tables                                                                                                                                                               |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Accounts  | `users`, `user_profiles` (city, diet, allergens, budget), `user_preferences`, `addresses`, `sessions` (SHA-256 of the token only)                                    |
| Catalogue | `restaurants` (with the untouched source record), `restaurant_hours`, `restaurant_categories`, `dishes`, `dish_ingredients`, `dish_allergens` (declared or inferred) |
| Ordering  | `carts` (version and per-order limits), `cart_items`, `order_confirmations`, `orders`, `order_items` (price and dish snapshot), `order_status_history`               |
| Assistant | `conversations`, `conversation_messages`, `tool_call_logs`                                                                                                           |

Money is stored in whole paise. Every user-owned query filters by `user_id`, and another user's record looks exactly like a missing one.

## Placing an order

```mermaid
sequenceDiagram
  actor U as User
  participant G as Genie or MCP client
  participant M as /mcp
  participant D as PostgreSQL
  U->>G: Something spicy under ₹300, no peanuts
  G->>M: set_order_limits, search_restaurants, add_to_cart
  M->>D: check diet, allergies, budget, hours, ETA
  G->>M: preview_order
  M->>D: re-check the cart, store hash(id), fingerprint, version, expiry
  M-->>G: exact bill and confirmation id
  G-->>U: preview
  U->>G: Yes
  G->>M: place_order(confirmation id)
  M->>D: lock confirmation and cart, re-check everything
  alt unknown, expired, used, or anything changed
    M-->>G: refused, no order
  else total above ₹2,000 without a second yes
    M-->>G: HIGH_VALUE_CONFIRMATION_REQUIRED
  else valid
    M->>D: create order, mark id used, empty cart (one transaction)
    M-->>G: order id
  end
```

The fingerprint covers dishes, quantities, notes, unit prices, fees, total and address. Two calls with one id queue on a row lock, and the second one finds it used. A unique constraint on the order's confirmation hash backs this up.

## Genie

`src/agent/genie.ts` runs one turn at a time per conversation:

1. A plain yes or no to the preview directly above is handled in code.
2. Limits in the message (budget, time, diet, allergies) are recorded with `set_order_limits` before any engine acts.
3. An engine plans the tool calls:
   - **Claude** (`llm.ts`) when `ANTHROPIC_API_KEY` is set: at most 12 steps and `GENIE_MAX_TOOL_CALLS` calls.
   - **Rules** (`rules.ts`): a deterministic planner for English and Hinglish, used when no key is set or the model fails before changing anything.
4. Every call goes through `Session.call`, which talks to `/mcp`, applies the gate and records the visible trace.
5. A reply that claims an order was placed when none was is corrected before it is shown.

Conversation state (stage, limits, last options, pending confirmation) lives in PostgreSQL. The confirmation id never reaches the model.

## Orders after placement

`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, or `CANCELLED` from the first two.

Each order stores when its next step is due. The simulator claims due orders with `SKIP LOCKED`, and reading an order also applies any overdue steps, so restarts and several instances are safe. `LIFECYCLE_SPEED` compresses time. The web app follows an order over server-sent events.

**ETA** is the slowest dish's preparation time plus travel time. Preparation is not summed because a kitchen cooks in parallel. See `src/domain/geo.ts` for the travel formula.

## Known trade-offs

- Rate limits are held in memory, so each instance counts separately. More than one instance needs a shared store.
- Genie calls `/mcp` over loopback HTTP. That costs a few milliseconds per call and keeps it on the same path as everyone else.
