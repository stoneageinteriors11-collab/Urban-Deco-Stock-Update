# Shopify login for the tool + Google sale price feed for Urban Deco

Status: nothing is built yet. To be carried out by Claude Code, one stage at a time.

## How to run this plan (for Claude Code)
Stop after each stage, say what changed and what the owner must do, and wait for the owner's go-ahead.
1. **Stage 1 = A1.** Remove the token route and banner. Small, goes live on its own, first.
2. **Stage 2 = A2.** Shopify login. The owner adds the Render secrets and deploys the callback address before the code goes live.
3. **Stage 3 = A3.** Replace the token. Owner steps only: guide, don't do. Not before Stage 2 is checked on the live site.
4. **Stage 4 = Part B.** The Google price file.

Rules:
- Put changed files in `Claude outputs/<stage>/new/` and originals in `/backup/`. Do not write over project files. The owner pastes them in, commits and pushes.
- Do not print, log or commit anything from `.env`. Ask the owner to set secrets in Render.
- `utils/richmondPrices.js` and `test/richmondPrices.test.js` had uncommitted changes on 28 Dec. Leave them alone.
- Settle the "to confirm" points of a stage before writing its code.
- Run the existing tests and the new ones before handing over. Do not run anything against the live store except read-only previews.
- One-line commit message per stage.

Two parts, in this order:
- **Part A: security.** Hide the Shopify token, and open the tool only after a valid Shopify login.
- **Part B: Google sale price feed.** Starts only after Part A is live and checked.

---

# Part A: Security (first)

## Problem (read from the code on 28 Dec, not tested on the live site)
- No page or route checks who is using it. The tool uses one saved Shopify token for everyone, so anyone with the address may be able to change prices, stock and products.
- `/auth/token?reveal=1` returns the full Shopify token to anyone.
- `/auth/disconnect` can be called by anyone.
- The two scheduled routes skip their check if `CRON_SECRET` is not set.

## A1. Stop showing the token
- `routes/auth.js`: delete `if (req.query.reveal === '1') return res.json({ token });`, then remove the whole `/auth/token` route.
- `public/index.html`: remove `showTokenNotice()` and its calls in the same change. It calls `/auth/token?reveal=1`; with only the line deleted, its "Copy token" button would copy a masked token, and pasting that into Render would break the connection.
- When the app is reconnected, the callback page shows the new token once, only to the person who has just logged in, with caching off. It is never written to the logs.

## A2. Open only with a valid Shopify login
How staff see it: open the tool, get sent to Shopify, log in (skipped if already logged in), come back to the tool. Asked again after 12 hours.

How it works:
1. No valid session: pages redirect to `/auth/login`; `/api` calls get 401.
2. `/auth/login` sends the browser to Shopify for OUR store only (`SHOPIFY_STORE`), asking for a per-user (online) login.
3. `/auth/login/callback` checks, and refuses if any fail: the one-time code belongs to this browser and is under 10 minutes old; Shopify's signature; the shop is exactly `SHOPIFY_STORE`; Shopify returned a staff user.
4. The per-user token is only used to confirm the person, then thrown away. It never replaces the saved token used by the syncs.
5. The browser gets a signed session cookie: HttpOnly, Secure, SameSite=Lax, 12 hours. It is signed with `SESSION_SECRET`, not kept on disk, so a Render restart does not log people out.
6. Optional `ALLOWED_EMAILS` on Render: only these staff get in. Empty = any staff member of the store who can open the app.

The check goes in `server.js` BEFORE `express.static` and every route, so the HTML pages are protected too and any page added later is protected by default.

Open without a Shopify login (nothing else):
| Path | Protected by |
|---|---|
| `/health` | Nothing needed. Used by the keep-awake pings |
| `/auth/login`, `/auth/login/callback` | They are the login |
| `/api/stock/scheduled-sync`, `/api/catalog/scheduled-update`, and the routes they call inside the app | `x-cron-secret` |
| `/api/google-feed/scheduled-build` (Part B) | `x-cron-secret` |
| `/api/google-feed/sale-prices.txt` (Part B) | Its own `GOOGLE_FEED_KEY` |

Also:
- A correct `x-cron-secret` is accepted for API calls. If `CRON_SECRET` is not set, refuse (today it lets everyone in). Secrets are compared in constant time.
- `/auth` (connect) and `/auth/disconnect` need a login. Disconnect becomes POST. The connect callback also checks the shop and uses a per-browser one-time code instead of `global._shopifyNonce`.
- Remove the open `cors()`: the pages and API share one address.
- `.github/scripts/call-render.sh`: wake with `/health` instead of `/api/images/feed/info`, which will need a login.
- Every page: on a 401, go to the login instead of showing an error. A long job already running is not stopped when a session ends.
- Header shows who is logged in, with a Log out button.
- If `SESSION_SECRET` or `CRON_SECRET` is missing on Render, the app says so clearly and stays closed.
- Local use (`npm run dev`): login can be skipped only with `LOCAL_NO_LOGIN=true` AND when not running on Render.

## A3. Replace the token (after A1 and A2 are live)
The old token may have been seen, so it must stop working.
1. Pick a time between stock syncs.
2. Dev Dashboard > Apps > the app > Settings > rotate the client secret. Update `SHOPIFY_API_SECRET` on Render. Keep the old secret for now.
3. Reconnect the app and put the new token in `SHOPIFY_ACCESS_TOKEN` on Render. Approve `read_discounts` in the same reconnect (Part B needs it).
4. Check that the token really changed, then run one stock sync by hand.
5. Revoke the old client secret. That is what makes the old token stop working.
6. Check that no other Urban Deco app uses the same client ID before step 5.
7. Look through recent price and product changes in Shopify for anything nobody recognises.

## Part A files
| File | Change |
|---|---|
| `utils/session.js` | NEW. Sign and check the session cookie, compare secrets safely |
| `utils/requireLogin.js` | NEW. The one check, with the open list above |
| `routes/auth.js` | Remove `/token`; add login, login callback, logout; tighten connect and disconnect |
| `server.js` | Put the check first; remove open `cors()` |
| `routes/stocksync.js`, `routes/catalog.js` | Refuse when `CRON_SECRET` is missing |
| `public/index.html` | Remove the token banner; Disconnect uses POST |
| `public/auth-guard.js` + one line in every page | NEW. 401 goes to login; name and Log out |
| `.github/scripts/call-render.sh` | Wake with `/health` |
| `shopify.app.toml` | Add the `/auth/login/callback` address |
| `test/login.test.js` | NEW |

## Part A setup by the owner
- Render: add `SESSION_SECRET` (long random text). Check that `CRON_SECRET` is set and matches GitHub. Optional `ALLOWED_EMAILS`.
- Deploy the new callback address with the app settings BEFORE pushing the code, or the login will fail.
- Staff need a Shopify staff account with permission to open this app.

## Part A tests
- No login: every page redirects and every route in `routes/` gives 401, except the open list. The test walks all registered routes, so a new one cannot be missed.
- Refused: wrong shop, changed signature, reused or old one-time code, changed or expired cookie, email not on the list.
- Scheduled sync works with the right secret; 401 with a wrong or missing one.
- `/auth/token` no longer exists, and no response contains the token.
- By hand: Incognito window goes to Shopify login; staff login works; run the GitHub stock sync once; run one long job from a page.

## Part A to confirm while building
- Whether Shopify allows a second callback address for this app without a new approval by the store owner.
- Whether the app is "public" or "custom" in the Dev Dashboard. Shopify says public apps must move to expiring tokens by 1 January 2027, with old-style tokens refused from 1 April 2027. If it is public, the token must refresh itself and A3 changes.

Commit messages:
- `fix: remove the route and banner that showed the Shopify token`
- `feat: open the tool only after a Shopify staff login`

---

# Part B: Google sale price feed (daily, automatic)

## Goal
Google Shopping shows the price the customer really pays (e.g. £850.00, not £999.99) whenever a sitewide automatic discount such as BOX15 is on, with no Shopify price changes.

## Why it is needed
- BOX15 is an automatic discount. The Shopify price stays at £999.99, so Simprosys sends £999.99.
- Simprosys only fills in a sale price from Shopify's compare-at price.

## How it works
1. Simprosys keeps sending the full product feed to Google (title, photo, link, stock, normal price).
2. This tool makes a small text file: product ID, sale price, sale dates.
3. Google downloads that file once a day from a link and adds the sale price to the matching product.

The file (tab separated):

    id	sale_price	sale_price_effective_date
    shopify_GB_9509293195505_47894113583345	850.00 GBP	2026-12-28T00:00+0000/2027-01-01T00:00+0000

## Rules
- Offer used: read live from Shopify. It must be ACTIVE, automatic, a percentage off products, open to every customer, with no minimum spend.
  - Customer-only discounts (the two "Trade Price" ones) are ignored.
  - None found = offer off. More than one found = change nothing and report it.
- Products: ACTIVE, published to the online store, and in the discount's collection(s) or product list. This leaves out Richmond Interiors and the Toulon Cream bed without hardcoding them.
- Sale price, worked out in pence: price − floor(price × % ÷ 100). Same as the theme and as Shopify checkout (checked 28 Dec: 999.99 → 850.00).
- ID: `shopify_GB_{productId}_{variantId}` (Simprosys "Global format", checked against the 28 Dec export).
- Dates: start = the discount's start. End = the discount's end date, or 96 hours after the build, whichever is sooner. If the tool stops, the sale price expires by itself.
- Offer off: publish the last item list with end dates in the past, so the sale price stops at Google's next download. (An empty file might be refused, leaving the old prices in place.)

## Files
| File | Change |
|---|---|
| `utils/googleFeed.js` | NEW. Pick the offer, work out prices, dates and file text, safety checks. No network calls, so easy to test. |
| `routes/googlefeed.js` | NEW. Routes below. Uses `utils/shopifyGql.js`. |
| `public/google-feed.html` | NEW. Current offer, item count, last build, last download, Preview, Rebuild now. |
| `server.js` | One line: mount at `/api/google-feed` (before the `*` route). |
| `public/index.html` | One button to the new page. |
| `.github/workflows/google-feed.yml` | NEW. Daily build, reusing `.github/scripts/call-render.sh`. |
| `shopify.app.toml` | Add `read_discounts` to the scopes. |
| `routes/auth.js` | Add `read_discounts` to the default scope list. |
| `test/googleFeed.test.js` | NEW. |

## Routes (`/api/google-feed`)
- `GET /sale-prices.txt?key=…` : the link Google downloads. Wrong or missing key = 401. Plain text. Never builds during the request, only hands over the last good file.
- `POST /scheduled-build` : protected by `x-cron-secret`. Refuses to run if `CRON_SECRET` is not set.
The page and the routes below need the Shopify login from Part A.
- `POST /preview` : counts plus 20 sample rows, changes nothing.
- `POST /rebuild` : same build, from the page.
- `GET /status` : last build, offer, counts, warnings, last download time.

## Keeping the file safe
Render wipes the disk on every restart, so a file kept only on disk would vanish.
- After each good build, save a copy in Shopify Files (`write_files` is already in the app's scopes).
- If the local file is missing, load the saved copy at startup and on Google's request.

## Safety checks (keep the last good file and report)
- Shopify read incomplete, or 0 products while an offer is on.
- Item count more than 20% different from the last build. "Rebuild now" can approve it.
- Any sale price that is 0, or not lower than the normal price.
- Discount over 50%.
- Only one build at a time.

## Timing
- Stock sync runs at 00:00, 06:00, 12:00 and 18:00 UTC. Do not overlap it.
- Build at 03:30 UTC. Google downloads at 05:00 UTC (GitHub schedules can start late, so there is a gap).
- After the build the workflow pings `/health` until about 06:00 UTC so Render is awake when Google calls.
- One missed download is harmless because of the 96 hour window.
- After a price change (Stock pricing, Richmond prices) or a new sale: Rebuild now, then "Update"/fetch in Merchant Center.

## Setup by the owner
1. Theme first: replace `structured-data-product.liquid` and `doc-head-social.liquid` in the live theme (delivered 28 Dec).
2. Add `read_discounts` to `SCOPES` on Render too (`routes/auth.js` reads it from there; its built-in default list needs the same addition). Deploy the new app scopes, then approve `read_discounts` by reconnecting the app. If the token on Render changes, update `SHOPIFY_ACCESS_TOKEN` / `SHOPIFY_API_TOKEN`.
3. Render environment: add `GOOGLE_FEED_KEY` (long random text, different from `CRON_SECRET`).
4. Merchant Center: turn on the "Advanced data source management" add-on, then Data sources > Supplemental sources > Add supplemental product data > link to a file. Paste the link, set Daily 05:00 UTC, link it to PRODUCTS SOURCE 1 (the file source with `shopify_GB_...` IDs; 15,116 products on 28 Dec). Do not link it to "Simprosys Feed (Merchant API)", which uses SKU IDs, or to "Shopify App API". Those two are duplicates the owner is reviewing.
5. Remove the manually uploaded BOX15 file if it was added, so two files don't compete.
6. End dates on discounts are optional. The owner usually does NOT set one, so the tool must work fully without it: each daily build moves the 96 hour expiry forward while the discount is active.
7. The owner always has an offer running: one sale is swapped for the next (BLACK15, PRE15, BOX15 ...), it is not switched off.
   - New offer with the SAME %: nothing to do, prices are the same.
   - New offer with a DIFFERENT %: change the discount and the theme's UD Offer %, press "Rebuild now", then fetch the file in Merchant Center.
   - Two sitewide offers active at once during a swap: keep the last good file and show a clear message naming both. The next build picks up the new one once the old one is off.
   - The "offer off" file stays only as a safety net.

## Tests
- Offer picking: BOX15 chosen, trade discounts ignored, none, two at once, ended, scheduled.
- Prices: 999.99 → 850.00, 1069.99 → 909.50, 1139.99 → 969.00, 485.09 → 412.33.
- Richmond and Toulon left out; dates (with and without an end date); offer-off file; every safety check; wrong key = 401.
- Existing tests still pass.
- By hand: Preview, compare 10 rows with the product page and basket, first Google download, then check 5 products in Merchant Center.

## Order of work (Part A first)
1. `utils/googleFeed.js` + tests
2. Routes, saved copy, status
3. Page and button
4. Workflow and scope
5. Preview on live data, then the first real download

Delivery: changed files in `Claude outputs/google-feed/new/`, originals in `/backup/`, install steps and a one-line commit message. Nothing written over the project files.

## To confirm while building
- That replacing a text file in Shopify Files works through the API. If not, save the data in a shop metafield in parts.
- That Merchant Center accepts the past-dated "offer off" file.
- Products with a real compare-at price (1 on 28 Dec: Jessica Ottoman bed). Simprosys sends £629.99 as the normal price while the page crosses out £485.09. Decide whether to send `price` too.

## Not included
- Replacing Simprosys. It still sends the products; this file only adds sale prices.
- The Simprosys XML link (Webgains or others). It keeps the full price. Could be a second step.

Commit message for Part B: `feat: daily Google sale price feed from the live Shopify discount`
