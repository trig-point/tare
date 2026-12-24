# Fill restaurant items from your own source

Tare keeps a catalog of restaurant menu items with prices, nutrition and how far each restaurant is from places you name. It ranks the items by protein value so you can pick a lunch that fits your target.

Tare ships no menu data and no client for any ordering or delivery service. It defines how restaurant items are stored and accepted, the way a driver interface does, and you fill the catalog from any source: a script of your own, an agent that collects menus and nutrition with a web scraper, a CSV you convert, or entries typed by hand. Whether a source allows that use is between you and that source; follow its terms.

Every example below uses made-up restaurants and numbers.

## Send a batch

Send a batch to `POST /api/restaurant-items/import` with a JSON body. Tare never fetches menus itself; your importer pushes them.

A batch is `{ "restaurants": [...] }`. Each restaurant has these fields, and unknown fields are rejected:

| Field | Meaning |
| --- | --- |
| `source` | A name for your importer, for example `my-feeder`. Together with `source_id` it identifies the restaurant. |
| `source_id` | The restaurant's stable id in your source. |
| `name` | Display name. |
| `distances` | List of `{ "place", "miles" }`. A place is any label you choose, such as `home` or `work`. Use an empty list if you have none. |
| `complete` | `true` only when `items` is the restaurant's whole menu. See [Complete menus](#complete-menus-and-gone-items). |
| `items` | The menu items. |

Each item has `source_id` (stable in your source) and `name`, optional `description` and `category`, and `variants`. A variant is a size or option:

| Field | Meaning |
| --- | --- |
| `variant` | The variant name, such as `Regular` or `Large`. An empty string means the item itself, for an item with no sizes. |
| `price_cents` | Optional whole number of cents in your own currency. Tare does not convert currencies. |
| `nutrition` | Optional. See below. |
| `toppings` | Optional list. See [Toppings](#toppings). |

Nutrition requires `kcal`, `provenance` and `source_note`, with optional `protein_g`, `carbs_g`, `fat_g` and `fiber_g`. To give a range, send both `kcal_low` and `kcal_high`; `kcal` must sit between them. `source_note` is a non-empty line saying where the numbers came from, such as "label on the menu page" or "weighed order, scale and photo".

Text fields are trimmed and must not be empty, except `variant`, which may be an empty string. Numbers must not be negative.

### Example batch

This batch has two made-up restaurants. The first sends its whole menu, with a size-specific price and nutrition for each size. The second sends only one item it has weighed, so it is partial.

```json
{
  "restaurants": [
    {
      "source": "my-feeder",
      "source_id": "maple-street-grill",
      "name": "Maple Street Grill",
      "distances": [
        { "place": "home", "miles": 1.4 },
        { "place": "work", "miles": 0.6 }
      ],
      "complete": true,
      "items": [
        {
          "source_id": "grilled-chicken-plate",
          "name": "Grilled Chicken Plate",
          "description": "Chicken breast, rice and greens",
          "category": "Plates",
          "variants": [
            {
              "variant": "Regular",
              "price_cents": 1295,
              "nutrition": {
                "kcal": 620,
                "protein_g": 52,
                "carbs_g": 48,
                "fat_g": 20,
                "provenance": "published",
                "source_note": "Nutrition table on the restaurant's menu page"
              },
              "toppings": [
                {
                  "name": "herb mayo",
                  "serving": "1 packet, 30 g",
                  "kcal": 210,
                  "fat_g": 23,
                  "provenance": "published",
                  "source_note": "Maple Street Grill nutrition guide",
                  "on_by_default": true
                }
              ]
            },
            {
              "variant": "Large",
              "price_cents": 1595,
              "nutrition": {
                "kcal": 800,
                "kcal_low": 700,
                "kcal_high": 900,
                "protein_g": 66,
                "provenance": "estimated",
                "source_note": "Scaled up from the Regular plate by portion weight"
              }
            }
          ]
        },
        {
          "source_id": "side-salad",
          "name": "Side Salad",
          "category": "Sides",
          "variants": [{ "variant": "", "price_cents": 499 }]
        }
      ]
    },
    {
      "source": "my-feeder",
      "source_id": "juniper-bowls",
      "name": "Juniper Bowls",
      "distances": [{ "place": "home", "miles": 2.9 }],
      "complete": false,
      "items": [
        {
          "source_id": "steak-rice-bowl",
          "name": "Steak Rice Bowl",
          "category": "Bowls",
          "variants": [
            {
              "variant": "",
              "price_cents": 1450,
              "nutrition": {
                "kcal": 710,
                "protein_g": 48,
                "carbs_g": 62,
                "fat_g": 28,
                "fiber_g": 6,
                "provenance": "measured",
                "source_note": "Weighed order on a kitchen scale"
              }
            }
          ]
        }
      ]
    }
  ]
}
```

A successful import returns the counts of what it did:

```json
{
  "restaurants": 2,
  "items": 3,
  "items_gone": 0,
  "nutrition_saved": 3,
  "nutrition_skipped": 0,
  "toppings_saved": 1,
  "toppings_skipped": 0
}
```

An invalid batch is rejected whole with HTTP 400 and the code `invalid_batch`, naming the path and reason of the first problem. A body that is empty or not valid JSON gets HTTP 400 with the code `invalid_request`. A body over 1 MiB gets HTTP 413. Send one restaurant per batch if a menu is large; a complete menu must fit in one batch.

Item ids are scoped to their restaurant. Re-sending an item with the same restaurant and `source_id` updates it instead of adding a duplicate. Do not send the same item twice in one batch. Each batch that contains an item records when it was last seen and clears any gone mark on it.

## Complete menus and gone items

Set `complete: true` only when `items` lists everything the restaurant currently serves. Then Tare marks as gone:

- every item of that restaurant that is missing from the batch, and
- every named variant that an item once had and the batch no longer lists. The empty variant (the item itself) is never marked gone on its own.

Gone items and variants stay stored, so measured nutrition survives menu changes. They do not show on the Restaurants page or in picks, and a gone variant never borrows the item's price. If one comes back in a later batch, complete or not, it is live again and keeps its nutrition.

With `complete: false`, nothing is marked gone. A closed restaurant is a complete batch with an empty `items` list.

## Provenance

Every nutrition record says how trustworthy it is:

| Provenance | Meaning |
| --- | --- |
| `measured` | You weighed it and worked out the numbers yourself. |
| `published` | The restaurant or the source published the numbers. |
| `estimated` | A guess, such as scaling another size or reading a similar dish. |

The order is measured over published over estimated. A write replaces the stored record for the same item and variant when its provenance is the same or higher. A lower one is skipped, so a routine nightly import can never overwrite a weighed number with an estimate. A skipped record does not fail the batch; it is counted in `nutrition_skipped` and the rest of the batch applies. Different variants of one item are independent.

A batch with no `nutrition` on a variant leaves existing nutrition alone, and one with no `price_cents` leaves the existing price alone. A new named variant is stored only when it carries a price or nutrition; one with neither is not saved.

## Toppings

A variant may list its toppings, so that picks can say what leaving one off, or asking for half, would save. Each entry has:

| Field | Meaning |
| --- | --- |
| `name` | The topping, such as `herb mayo`. Unique within the list. |
| `serving` | The published serving the numbers are for. |
| `kcal` | Calories in the full default amount on this exact variant. |
| `protein_g`, `carbs_g`, `fat_g` | Optional. |
| `provenance` | Always `published`. |
| `source_note` | The guide the numbers come from. |
| `on_by_default` | See below. |

- Set `on_by_default` to `true` only when your source confirms that the topping comes on this exact variant and is counted in the calories the source lists for that variant, whether or not this batch repeats the nutrition.
- Send numbers for the full default amount on that exact variant. A named variant never borrows the empty variant's toppings. Leave out a topping whose published serving does not match.
- A batch with no `toppings` on a variant keeps its list, `[]` clears it, and a list replaces it. If one batch sends several lists for a variant, the last one wins. Lists are saved after the batch's prices and nutrition, even when its nutrition is skipped.
- A list is saved only when the variant is already stored; it never creates one. The response counts toppings in `toppings_saved` and `toppings_skipped`.
- Toppings of a gone variant stay stored and hidden, and return with it.
- A batch that leaves out `toppings` keeps the old list even if the recipe changed. When your importer sees that a default topping or its portion changed, send a new list, or `[]`.

Picks and the Restaurants page name up to two default toppings of 50 kcal or more, largest first, for example "No herb mayo saves 210 kcal, half saves 105". The score, the order and the listed calories are still those of the item as stored.

To log an item with a default topping left off or halved, promote the item, then send `log_food` (or `POST /api/intake`) its `food_id`, `servings` and `topping_changes`, for example `[{ "name": "herb mayo", "amount": "none" }]`. `amount` is `none` or `half` and applies to every serving. The entry takes the item's published numbers less that amount and notes the change. A macro the topping does not list stays the full item's, and the note says so. Editing the servings later keeps the change. Two limits:

- Only published numbers can be changed. A weighed item refuses `topping_changes`, though picks still show its savings.
- The web screens have no control for this and do not show the note.

## How ranking works

Each live variant that has protein, kcal and a price gets a value score:

```
(protein g / kcal * 100) * (protein g / dollars)
```

Protein per calorie alone favors small, expensive plates; protein per dollar alone favors huge, calorie-heavy ones. Multiplying them rewards items that are lean and cheap for their protein. The Regular plate in the example above scores about 33.7 (8.4 g per 100 kcal times 4.0 g per dollar).

A variant is priced with its own price. Only when it has none does the ranking use the item's empty-variant price, and it marks the result as using the base price. A variant with no protein, kcal or price has no score and sorts after the scored ones. Estimated items carry the label "Estimate, worth testing".

## Where to see results

- **Restaurants page.** Open You, then Restaurants. It lists every live item and variant with scores, distances and provenance, and sorts and filters them. An empty catalog says to send items to the import endpoint.
- **`list_restaurant_picks` MCP tool.** It returns the best-scoring items first. All inputs are optional: `place` (a label from `distances`), `max_miles` (needs `place`), `min_protein_g`, `max_kcal`, `text` (matches restaurant name, item name, category or description) and `limit` (default 20, at most 100). Each result carries its provenance and source note.

An agent can also send a batch through the `import_restaurant_items` MCP tool, which takes the same batch. The MCP endpoint accepts bodies up to 64 KiB, so use HTTP for large menus.

## Authenticate your importer

The import route accepts the same people and agents as the rest of the API, and writes only to the authenticated person's catalog.

- **Cloudflare Access mode.** Create a Cloudflare Access service token for your importer, add the Access policy that lets it through, and import it with Add an agent in Settings (an administrator does this). The token maps to the account the administrator chose when adding the agent, so its imports go into that account's catalog. Then send the token with each request using Cloudflare's service token headers. See [Deploy Tare](deploy.md#https-and-login-mode).
- **Password mode.** There are no service tokens. Sign in with a JSON `POST /api/session` carrying `username` and `password` and the `X-Requested-With` header, keep the `tare_session` cookie it sets, and send it with each request. Sessions expire after `TARE_SESSION_DAYS` (default 30), counted from sign-in. A scheduled feeder must sign in again when a request returns 401, or before the session ends.

A request that is not a GET must also carry the header `X-Requested-With: XMLHttpRequest`, except with a service token.

Example for Access mode, with a placeholder host and token values kept in environment variables:

```sh
curl -sS --fail-with-body -X POST "https://tare.example.com/api/restaurant-items/import" \
  -H "CF-Access-Client-Id: $TARE_FEEDER_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $TARE_FEEDER_CLIENT_SECRET" \
  -H "Content-Type: application/json" \
  --data @batch.json
```

For password mode, sign in first, then send the batch with the cookie. `--fail-with-body` makes curl exit non-zero on an HTTP error such as 401, so a scheduler can notice and sign in again:

```sh
curl -sS --fail-with-body -X POST "https://tare.example.com/api/session" \
  -c cookies.txt \
  -H "X-Requested-With: XMLHttpRequest" \
  -H "Content-Type: application/json" \
  --data "$(jq -n --arg username "$TARE_FEEDER_USERNAME" --arg password "$TARE_FEEDER_PASSWORD" '{$username, $password}')"

curl -sS --fail-with-body -X POST "https://tare.example.com/api/restaurant-items/import" \
  -b cookies.txt \
  -H "X-Requested-With: XMLHttpRequest" \
  -H "Content-Type: application/json" \
  --data @batch.json
```
