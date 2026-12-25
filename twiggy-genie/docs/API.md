# Commerce API

JSON over HTTP. Send `Authorization: Bearer <token>` on everything except `/health`, sign-up, login and evaluation tokens. Money is in rupees. The server applies the signed-in user's diet, allergies and budget to every route.

Errors always look like this, with a matching HTTP status:

```json
{
  "error": {
    "code": "ALLERGEN_CONFLICT",
    "message": "Pad Thai contains peanut, which you are allergic to."
  }
}
```

## Accounts

| Route                       | Body                                                                                                    | Returns                                 |
| --------------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `POST /api/auth/signup`     | `name`, `email`, `password` (10+ characters), `diet`, `allergens`, `city`, `budget`, optional `address` | 201 `token`, `expires_at`               |
| `POST /api/auth/login`      | `email`, `password`                                                                                     | `token`, `expires_at`                   |
| `POST /api/auth/logout`     |                                                                                                         | 204; revokes this token                 |
| `POST /api/auth/logout-all` |                                                                                                         | 204; revokes every token                |
| `POST /api/auth/tokens`     |                                                                                                         | 201; a separate token for an MCP client |
| `GET /api/profile`          |                                                                                                         | The profile                             |
| `PATCH /api/profile`        | Any of `name`, `diet`, `allergens`, `city`, `budget`, `cuisines`, `spice_level`, `remember_orders`      | The new profile                         |

The web app sends `x-twiggy-client: web` to receive an `httpOnly` cookie instead of a token.

### Evaluation token

`POST /api/eval/token` creates a new isolated user on every call. No sign-in is needed. In production it is off unless enabled, and may need an `x-eval-secret` header (see SECURITY.md).

```bash
curl -X POST http://localhost:8080/api/eval/token \
  -H 'content-type: application/json' \
  -d '{"diet":"jain","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

```json
{ "token": "twg_..." }
```

`diet` is `veg`, `jain`, `eggetarian` or `nonveg`. The token works on this API and on `/mcp` for 24 hours.

## Browsing

| Route                           | Query                                                                                                                                                                                                                                                                                                           |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/restaurants`          | `query`, `city`, `cuisine`, `category`, `diet`, `allergens` (comma separated), `min_price`, `max_price`, `min_rating`, `max_eta_minutes`, `min_spice`, `max_spice`, `nonveg_only`, `jain`, `include_closed`, `include_over_budget`, `sort` (`relevance`, `price`, `rating`, `eta`), `limit` (1 to 50), `offset` |
| `GET /api/restaurants/:id/menu` | `query`, `category`, `diet`, `max_price`, `max_spice`, `only_suitable`                                                                                                                                                                                                                                          |
| `GET /api/facets`               | Cities and cuisines available                                                                                                                                                                                                                                                                                   |

Search returns open restaurants with their matching dishes, `total_dishes` and `next_offset`. Dishes above the user's usual budget are left out unless `include_over_budget` is true. `hidden_matches` counts what was left out for diet, allergies, budget and other limits, `corrected_words` lists misspellings it fixed, and `unmatched_words` lists words that match nothing. Unknown query parameters are rejected.

## Cart

One cart per user, holding dishes from one restaurant. Every route returns the whole cart: items, fees, total, ETA, address, limits and `validation`.

| Route                        | Body                                                                                                           |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `GET /api/cart`              |                                                                                                                |
| `POST /api/cart/items`       | `dish_id`, `quantity` (1 to 20), optional `customization`                                                      |
| `PATCH /api/cart/items/:id`  | `quantity`; 0 removes the line                                                                                 |
| `DELETE /api/cart/items/:id` |                                                                                                                |
| `DELETE /api/cart`           |                                                                                                                |
| `PUT /api/cart/limits`       | `max_total`, `max_eta_minutes`, `diet`, `allergens`: limits for this order, which can only tighten the profile |
| `PUT /api/cart/address`      | `line`, optional `city`, `label`, `lat`, `lng`                                                                 |

## Group orders

While you are in someone's group, the cart routes above act on the shared cart. All three routes return the cart, whose `group` field shows your role, the host, who is in it and, for the host, `invite_code`.

| Route                  | Body   | Notes                                                                  |
| ---------------------- | ------ | ---------------------------------------------------------------------- |
| `POST /api/group`      |        | Opens a group on your cart, or renews the code. Codes last three hours |
| `POST /api/group/join` | `code` | Your own cart is kept for later                                        |
| `DELETE /api/group`    |        | A guest leaves with their dishes. The host closes the group            |

Errors: `GROUP_NOT_FOUND` (404), `ALREADY_IN_GROUP`, `GROUP_FULL`, `NOT_IN_GROUP`, `GROUP_CLOSED` (409), and `GROUP_HOST_ONLY` (403) when a guest tries to preview, place or change the address.

## Orders

| Route                         | Body                                                                                               | Notes                                                                  |
| ----------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `POST /api/orders/preview`    |                                                                                                    | Re-checks the cart. Returns `confirmation_id`, `expires_at`, `preview` |
| `POST /api/orders`            | `confirmation_id`, `confirm_over_budget` above the usual budget, `confirm_high_value` above ₹2,000 | 201 with the order                                                     |
| `GET /api/orders`             |                                                                                                    | `limit` (1 to 50), `offset`                                            |
| `GET /api/orders/:id`         |                                                                                                    | Status, history, ETA                                                   |
| `GET /api/orders/:id/events`  |                                                                                                    | Server-sent `order` events until delivered                             |
| `POST /api/orders/:id/cancel` |                                                                                                    | While `PLACED` or `ACCEPTED`                                           |

Placement fails with `CONFIRMATION_INVALID` (403), or with 409 for `CONFIRMATION_EXPIRED`, `CONFIRMATION_ALREADY_USED`, `CONFIRMATION_STALE`, `BUDGET_CONFIRMATION_REQUIRED` and `HIGH_VALUE_CONFIRMATION_REQUIRED`. The last two leave the confirmation id valid, so the call can be repeated with the flag. A cart that breaks a rule gets `CART_INVALID` (422) with the list of `issues`.

## Genie

| Route                                        | Body                                                                                                                                                        |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/genie`                             | Which engine is active                                                                                                                                      |
| `GET /api/genie/conversations`               |                                                                                                                                                             |
| `POST /api/genie/conversations`              | 201 `id`                                                                                                                                                    |
| `GET /api/genie/conversations/:id`           | Stage and messages                                                                                                                                          |
| `POST /api/genie/conversations/:id/messages` | `text`. JSON by default. With `Accept: text/event-stream` it streams `text`, `tool`, `options`, `cart`, `preview`, `order`, `stage`, then `done` or `error` |

## Other

`GET /health` returns 200 when the database answers and 503 otherwise. `POST /mcp` is the MCP endpoint; see [MCP_TOOLS.md](MCP_TOOLS.md).
