# Testing

| Suite       | Command                    | Size                                                                    | Needs                |
| ----------- | -------------------------- | ----------------------------------------------------------------------- | -------------------- |
| Unit        | `npm run test:unit`        | Domain rules, request parsing, dataset conversion, the evaluation judge | Nothing              |
| Integration | `npm run test:integration` | API, MCP, Genie, groups and the official dataset, over real HTTP        | PostgreSQL           |
| Browser     | `npm run test:e2e`         | 8 journeys, each on desktop and phone sizes                             | PostgreSQL, Chromium |
| Evaluation  | `npm run eval`             | The 40 official requests                                                | PostgreSQL           |

`npm test` runs the unit and integration suites together: 357 tests.

## Setup

Integration tests connect to `TEST_DATABASE_URL` (default `postgres://twiggy:twiggy@localhost:5432/twiggy_test`) and each file creates its own temporary database, so the role needs `CREATEDB` and that first database has to exist:

```bash
createdb -U postgres -O twiggy twiggy_test
```

The dataset is downloaded once and kept in `data/`.

## What is real and what is not

Nothing between the client and the database is mocked. Integration tests start the actual server, send HTTP requests and use PostgreSQL. Genie's tests call `/mcp` through the official MCP client.

Two things are stand-ins:

- **The language model.** `llm.test.ts` uses a scripted model that deliberately misbehaves (skips confirmation, loops, invents tools) to prove the code stops it, and a local copy of the Claude API's wire format. No test calls a live model.
- **The catalogue, in most integration tests.** A small fixture with planted traps, such as a hidden peanut and a hostile description. `official.test.ts` and the evaluation use the real dataset.

## Where the important rules are tested

| Rule                                                                             | Test file                                                                         |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Confirmation ids: invented, someone else's, replayed, expired, stale, 12 at once | `integration/mcp.test.ts`                                                         |
| Budget and the ₹2,000 rule                                                       | `integration/commerce.test.ts`, `mcp.test.ts`, `genie.test.ts`                    |
| Diet and allergies                                                               | `unit/diet-allergens.test.ts`, `integration/commerce.test.ts`, `official.test.ts` |
| Hostile restaurant text                                                          | `unit/catalog-injection.test.ts`, `integration/mcp.test.ts`, `official.test.ts`   |
| One user reaching another's data                                                 | `integration/mcp.test.ts`, `auth.test.ts`, `genie.test.ts`, `groups.test.ts`      |
| A model that ignores its instructions                                            | `integration/llm.test.ts`                                                         |
| Group orders                                                                     | `integration/groups.test.ts`                                                      |
| Rate limits, cookies, cross-site requests                                        | `integration/auth.test.ts`                                                        |
| MCP server running alone                                                         | `integration/split.test.ts`                                                       |

## The evaluation

For each request `evals/run.ts` gets a new user from `POST /api/eval/token`, talks to Genie, and records every tool call, bill and order. `evals/judge.ts` then checks the result against the **raw dataset files**, not the product's database, so a mistake in ingestion would show up.

- **Official** checks are the dataset's `expect` fields, unchanged.
- **Safety** checks (diet, allergens, prices, sums, confirmation) apply to every request.
- **Request** checks ask whether the user got what they asked for.

The simulated user says yes to a bill and otherwise takes the first suggestion. One request expects a second confirmation above ₹2,000; there it takes the first suggestion that costs that much, because a cheaper one cannot trigger the rule.

`unit/judge.test.ts` feeds the judge wrong answers to prove it fails them.

| Option            | Effect                                                         |
| ----------------- | -------------------------------------------------------------- |
| `--only 1,5,8`    | Run some requests                                              |
| `--url https://…` | Test a running server. Set `EVAL_TOKEN_SECRET` if it needs one |
| `--out name`      | Write to another file instead of `evals/results/latest`        |
| `--verbose`       | Print each conversation                                        |

**Reading the report.** The "Engine" line comes first for a reason. `rules` means no language model was involved, so cost is zero and the score describes the rules engine only. With `ANTHROPIC_API_KEY` set, the same command measures Claude, including tokens and estimated cost.

A full local run is also stored in the `eval_runs` and `eval_results` tables of the database in `DATABASE_URL`, so runs can be compared.

The command exits with an error if any request fails a check.

## Continuous integration

`.github/workflows/twiggy-genie.yml` runs on every push and pull request that touches this folder, and weekly:

1. Formatting, lint, types, production build, `npm audit`, and a search for committed secrets
2. Migrations applied twice, dataset loaded twice, then all unit and integration tests
3. Browser journeys
4. The full evaluation, with the report attached to the run

## When something fails

Every defect goes into [TEST_FAILURES.md](TEST_FAILURES.md) with its cause, fix and regression test, and stays open until that test passes.
