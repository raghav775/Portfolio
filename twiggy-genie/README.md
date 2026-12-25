# Twiggy Genie

Food ordering you can talk to. Say "something spicy under ₹300, no peanuts" and Genie finds it, shows the exact bill and orders it once you say yes. Any AI assistant that speaks MCP can do the same through its own connection.

There are three parts on one set of rules:

- **Commerce API**: accounts, search, cart, orders and tracking.
- **MCP server** at `/mcp`: 17 tools for Claude Desktop, Cursor or any other MCP client.
- **Genie**: a web app and assistant that uses those same MCP tools, with no private shortcuts.

Diet, allergies, budget and confirmation are enforced on the server, so neither a language model nor an outside client can talk its way past them.

**Status.** All mandatory features are built and tested locally and in CI. It is not deployed yet, and Genie's Claude engine has only been tested against a stand-in for the Claude API. [IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md) says exactly what is verified and how.

## Quick start

You need Node 22 and PostgreSQL 16 (the versions it is tested on).

```bash
git clone -b claude/zealous-johnson-btjkz9 https://github.com/raghav775/Portfolio.git && cd Portfolio/twiggy-genie && npm ci
```

The app is on this branch until it is merged; after that, leave out `-b` and the branch name.

Create the database (any PostgreSQL user that may create extensions will do):

```bash
psql -U postgres -c "CREATE ROLE twiggy LOGIN PASSWORD 'twiggy' CREATEDB" -c "CREATE DATABASE twiggy OWNER twiggy"
```

Download, check and load the official dataset, build, and start:

```bash
npm run ingest && npm run build && npm start
```

Open http://localhost:8080. The defaults match the database above; [.env.example](.env.example) lists every setting. For development, run `npm run dev` (API, MCP and Genie) and `npm run dev:web` (web app with live reload) in two terminals.

## What it does

| Feature      | Notes                                                                                                                                                           |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Accounts     | Sign-up, login, "log out everywhere", diet, allergies, city, budget, favourite cuisines, spice level                                                            |
| Search       | Dish, cuisine, restaurant, price, rating, delivery time, spice, Jain. Tolerates small misspellings and says why matching dishes were left out                   |
| Cart         | One restaurant at a time, notes per dish, limits for a single order                                                                                             |
| Orders       | Exact preview, single-use confirmation, live tracking, cancellation until cooking starts                                                                        |
| Genie        | English and Hinglish, multi-turn changes ("make it two", "swap the paneer"), one short question when something is unclear, visible list of tool calls           |
| Group orders | Several people add to one cart. Each dish is checked against the person it is for. Only the host sees the address and can order                                 |
| Your usual   | "Order my usual from Masala Cafe" uses your real order history, and can be turned off                                                                           |
| Voice        | Dictate a message and hear the answer, in browsers that support it. A dictated message still has to be sent by hand                                             |
| Time of day  | Open-ended requests get breakfast or snack ideas first. It never overrides diet, allergies or budget. Weather is not used because the app has no weather source |

## Using it from an AI assistant

Create a token. This one belongs to a fresh test user; your own account can make one with `POST /api/auth/tokens`.

```bash
curl -X POST http://localhost:8080/api/eval/token -H 'content-type: application/json' -d '{"diet":"jain","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

### Claude Desktop

Claude Desktop starts local programs, so a small bridge (`mcp-remote`) passes the token on. In `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "twiggy": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "http://localhost:8080/mcp",
        "--header",
        "Authorization:${AUTH}"
      ],
      "env": { "AUTH": "Bearer twg_YOUR_TOKEN" }
    }
  }
}
```

This exact command was tested by a script that started it and ordered through it. The Claude Desktop app itself was not available for testing.

### Cursor and other clients with HTTP support

```json
{
  "mcpServers": {
    "twiggy": {
      "url": "http://localhost:8080/mcp",
      "headers": { "Authorization": "Bearer twg_YOUR_TOKEN" }
    }
  }
}
```

### MCP Inspector

```bash
npx @modelcontextprotocol/inspector --cli http://localhost:8080/mcp --transport http --header "Authorization: Bearer twg_YOUR_TOKEN" --method tools/list
```

Leave out `--cli` and `--method` for the browser version: choose "Streamable HTTP", enter the URL and add the `Authorization` header.

### Tools

`search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order` and `cancel_order` are the required eight. Nine helpers edit the cart, set limits for one order, change the address, run group orders, and read the profile and past orders. [docs/MCP_TOOLS.md](docs/MCP_TOOLS.md) has every input, output and error, generated from the code.

## How an order is protected

1. `preview_order` checks everything again and returns the bill with a random confirmation id, valid for 10 minutes.
2. `place_order` accepts only that id, once, from the same user, with the same cart, prices, fees, total and address.
3. Above your usual budget it also needs `confirm_over_budget`. Above ₹2,000 it needs `confirm_high_value`. A limit you state for one order cannot be exceeded at all.
4. Genie adds its own check: it places an order only when your last message is a plain yes to the bill directly above it.

Orders then move through `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`. Progress is simulated from stored times, 10 times faster than real life by default (`LIFECYCLE_SPEED`).

Delivery time is the slowest dish's preparation plus travel: straight-line distance × 1.3 at 20 km/h.

## The dataset

`npm run ingest` downloads the official archive, checks its SHA-256, validates every row, and loads 120 restaurants and 3,000 dishes. Running it again changes nothing. Original records are kept beside the working copy, and safety corrections can only make a dish more restricted. The findings are in [docs/DATASET_REPORT.md](docs/DATASET_REPORT.md).

Some things to know about the data:

- It has no fees, so Twiggy charges ₹15, ₹25 or ₹40 for delivery (up to 3 km, up to 6 km, farther) and ₹5 for service. **These amounts are an assumption.**
- It has both an `is_open` flag and listed hours. The flag decides. Set `ENFORCE_OPEN_HOURS=true` before ingesting to apply the hours too.
- It has no ingredient lists. If you say "no mushrooms", Genie skips dishes with that name and tells you it cannot check further. An allergy to something restaurants don't report, such as sesame, therefore blocks every dish instead of guessing.
- Some of the 40 sample requests cannot be met literally: no open restaurant in Hyderabad has egg fried rice, for example. Genie says so and offers something that fits.

## Tests and evaluation

```bash
npm run typecheck && npm run lint && npm test
```

```bash
npx playwright install chromium && npm run test:e2e
```

```bash
npm run eval
```

The evaluation runs all 40 official requests end to end: token endpoint, Genie, MCP tools, database, then an independent judge that reads the raw dataset. The last run met **40 of 40** with no diet, allergy, budget or confirmation violations. **That run used the built-in rules engine, so it says nothing about how well a language model does.** Full results: [evals/results/latest.md](evals/results/latest.md). See [TESTING.md](TESTING.md) for what each suite covers.

## Genie's two engines

Set `ANTHROPIC_API_KEY` and Genie uses Claude (`GENIE_MODEL`). Without a key, or if the model fails before it has changed anything, a deterministic rules engine answers instead. Both go through the same tools and the same checks.

## Deployment

One Node process and one PostgreSQL database are enough.

**Render.** [render.yaml](render.yaml) describes both. Choose New > Blueprint, select this repository and branch, set the blueprint path to `twiggy-genie/render.yaml` and apply. The first start creates the tables and loads the dataset. Its build and start commands were tested on a fresh clone, but the blueprint has not been run on Render.

**Any other host.** Build with `npm ci --include=dev && npm run build`, start with `node dist/main.js`, and set at least:

| Variable                                  | Value                                                                               |
| ----------------------------------------- | ----------------------------------------------------------------------------------- |
| `NODE_ENV`                                | `production`                                                                        |
| `DATABASE_URL`                            | Your database. Add `DATABASE_SSL=true` if it needs TLS                              |
| `SEED_ON_START`                           | `true` loads the dataset into an empty database                                     |
| `TRUST_PROXY_HOPS`                        | `1` behind a typical host's proxy, so rate limits see real addresses                |
| `EVAL_TOKEN_ENABLED`, `EVAL_TOKEN_SECRET` | Only if evaluators need the token endpoint. They send the secret as `x-eval-secret` |

There is also a [Dockerfile](Dockerfile), which has not been built yet because no Docker daemon was available.

**MCP on its own.** Start a second copy with `SERVE=mcp` to serve only `/mcp` and `/health`, and point Genie at it with `MCP_URL`. It keeps no session state, so you can run as many copies as you like.

**Check a deployment** by running the full evaluation against it:

```bash
EVAL_TOKEN_SECRET=your-secret npm run eval -- --url https://your-app.example --out deployed
```

## Limitations

- Payments, email verification, password reset and real couriers are out of scope. Order progress is simulated.
- An address without coordinates is placed at the city centre, because there is no geocoder.
- Rate limits are kept in memory, so each copy of the server counts separately.
- The rules engine understands food requests, not open conversation.
- Browser speech recognition may send audio to the browser's vendor.

Next steps would be measuring the Claude engine on the 40 requests, a shared rate-limit store, address lookup and payments.

## More

[ARCHITECTURE.md](ARCHITECTURE.md) · [SECURITY.md](SECURITY.md) · [TESTING.md](TESTING.md) · [API](docs/API.md) · [MCP tools](docs/MCP_TOOLS.md) · [Requirement status](IMPLEMENTATION_STATUS.md) · [Failure log](TEST_FAILURES.md)

Built with TypeScript, Fastify, PostgreSQL, the official MCP and Anthropic SDKs, React, Vite and Tailwind.
