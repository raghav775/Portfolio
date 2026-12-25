# Security

## What is protected, and from whom

| Threat                                                               | Defence                                                                                                                                                                      | Tested in                                                     |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Reading or changing another user's cart, order, chat or confirmation | Every query filters by the authenticated user; foreign ids answer exactly like unknown ones                                                                                  | `integration/mcp.test.ts`, `auth.test.ts`, `genie.test.ts`    |
| An order without consent                                             | `place_order` needs an id from `preview_order`: 256-bit, single use, expiring, bound to user, cart version, prices, fees, total and address                                  | `integration/mcp.test.ts`                                     |
| Duplicate orders from retries or races                               | Row locks in one transaction and a unique confirmation per order                                                                                                             | `integration/mcp.test.ts` (12 parallel calls, one order)      |
| A model that is wrong or manipulated                                 | Rules are enforced in services. Genie also needs a user message that is plain agreement to the preview directly above, and a second one above ₹2,000                         | `integration/llm.test.ts` (scripted hostile model)            |
| Prompt injection in restaurant or dish text                          | Text that tries to instruct an AI is withheld; the rest is labelled untrusted. Tool permissions do not depend on it                                                          | `integration/mcp.test.ts`, `unit/catalog-injection.test.ts`   |
| Unsafe food                                                          | One guard for diet and allergens. Unknown allergen data blocks a dish for anyone with an allergy                                                                             | `unit/diet-allergens.test.ts`, `integration/commerce.test.ts` |
| A guest in a group order                                             | Guests change only their own lines and never see the address or code. Other people's problems are reported without the reason. Names and notes are screened for instructions | `integration/groups.test.ts`                                  |
| Spending more than intended                                          | A stated limit is absolute. Going over the usual budget or ₹2,000 needs its own flag                                                                                         | `integration/commerce.test.ts`, `mcp.test.ts`                 |
| A yes that is not one                                                | Genie accepts only plain agreement to the bill directly above. A number in it must equal that bill's total                                                                   | `unit/nlu.test.ts`, `integration/genie.test.ts`               |
| Price tampering                                                      | No tool or route accepts a price; placement re-reads prices and stops if they changed                                                                                        | `integration/mcp.test.ts`                                     |
| Password guessing                                                    | argon2id, five failures lock an account for 15 minutes, per-address limits, same response time for unknown emails                                                            | `integration/auth.test.ts`                                    |
| Token theft from the database or logs                                | Only SHA-256 hashes are stored; `Authorization` and cookies are redacted; confirmation ids are redacted in tool logs                                                         | `integration/auth.test.ts`, `mcp.test.ts`                     |
| Cross-site requests                                                  | `httpOnly`, `SameSite=Lax`, `Secure` cookie in production, plus an Origin check on every cookie-authenticated write                                                          | `integration/auth.test.ts`                                    |
| Script injection in the page                                         | React escaping, no raw HTML, strict Content-Security-Policy with no inline scripts                                                                                           | `src/http/app.ts`                                             |
| SQL injection                                                        | Parameterised queries throughout                                                                                                                                             | `integration/mcp.test.ts` (malformed input)                   |
| Flooding                                                             | Limits per token, per address for sign-in and evaluation tokens, and per address for invalid tokens; 256 KB bodies; paged results                                            | `integration/auth.test.ts`                                    |
| Runaway agent                                                        | Caps on steps, tool calls and time; one turn at a time per conversation                                                                                                      | `integration/llm.test.ts`                                     |
| Leaking internals                                                    | Unexpected errors are logged and answered with a generic message                                                                                                             | `integration/mcp.test.ts`                                     |

## Food safety

- A dish's own label is a starting point. Its name and ingredients can only make it stricter: a "vegetarian" dish named after chicken is not served to vegetarians.
- Allergens are matched by name and alias in English and Hindi. "Vegan" also excludes dairy.
- The dataset reports eight allergens. An allergy to anything else blocks every dish without an ingredient list, because its absence can't be confirmed.
- A food that is not a tracked allergen, such as mushroom, is skipped by name, and Genie says it cannot check further.

## Tokens

- Web sessions last 7 days in an `httpOnly` cookie that page scripts cannot read.
- API and MCP tokens (`twg_…`) last 30 days and evaluation tokens 24 hours. "Log out everywhere" revokes all of them.
- A token allows ordering as its user. Give one to an assistant only if that is what you want.

## Evaluation endpoint

`POST /api/eval/token` creates a fresh, isolated account without a password. It is **off by default when `NODE_ENV=production`**. If you enable it there, set `EVAL_TOKEN_SECRET`; callers then have to send it as `x-eval-secret`. Leaving the secret unset in production makes it public.

## Secrets

Configuration comes from environment variables only. `.env` is ignored by git, and CI fails if something that looks like a key or token is committed.

## How it was tested

Automated tests cover the threats above. The system was also attacked by hand through the API, MCP and chat: made-up and reused confirmation ids, 12 simultaneous placements, another user's ids, hostile dish text, forged proxy headers, invented tokens, unusual phrasing, and guests trying to take over a group. What that found is in [TEST_FAILURES.md](TEST_FAILURES.md), including two cases where Genie could have placed an order the user had not meant to agree to (33 and 38). Both are fixed and have regression tests.

Nobody outside the project has reviewed it.

## Limits of this design

- Injection detection is pattern based, so some hostile text will get through. That is why no permission depends on it.
- An outside MCP client decides what counts as the user's yes. The server guarantees a fresh preview and, above ₹2,000, an explicit extra flag, but it cannot see the conversation. Genie can, and checks it.
- Allergen inference uses names and ingredients. It is not medical advice, and a dish with no declared or inferred allergens may still have been near one.
- There is no email verification, password reset or payment.
- Rate limits are per instance.
- Anyone holding a group code can join until it expires or the group closes. Codes have 40 bits of randomness. The host sees who joined, but cannot remove one person without closing the group.
