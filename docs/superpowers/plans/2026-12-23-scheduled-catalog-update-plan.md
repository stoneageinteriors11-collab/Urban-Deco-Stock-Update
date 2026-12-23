# Scheduled catalog update for Urban Deco (after every stock sync)

Status: PLAN ONLY. Nothing is built. Waiting for approval.

## Goal
Right after each stock sync (every 6 hours), for Urban Deco only:
1. Remove: products/variants no longer in CFS are set to Draft (same as Step 3 "Set Selected to Draft"; never deleted).
2. Import: new CFS products are created, renamed from the saved name book, get photos, and are set Active.
3. Collections for the new products are created automatically.

Exactly the existing logic, run without anyone clicking. Nothing new in what it does.

## Owner decisions (2026-12-23)
- Orphans: set to Draft, not deleted.
- Timing: every 6 hours, right after each stock sync (same trigger, not a separate schedule).
- New products: Active (today the import creates Drafts and staff activate them).
- Collections: created automatically.

## How
- New route `POST /api/catalog/scheduled-update`, protected by `x-cron-secret` like `/api/stock/scheduled-sync`.
- `.github/workflows/stock-sync.yml`: a second step after the stock-sync step (runs only after it ends, so the two never overlap).
- Reuse: Step 3 compare + set-to-draft (routes/stocksync.js / brandsync), Import new brand planner/create/retry-photos/activate/collections (routes/brandimport.js). The route calls the same functions; no copy of the logic.
- Log of every run (removed, created, activated, skipped, errors) saved like latest-sync-log.json and downloadable as CSV.

## Safety (proposed, need approval)
- Cap: if the remove job would draft more than N products in one run (suggest 20), do nothing and report.
- Lock: do not start while another sync/import run is active.
- Activate only a product whose photos downloaded OK and that passed the import's own checks; otherwise leave it Draft and list it in the log.
- Warm-up + retry on 429/502/503/504 for the workflow calls (the existing failures).
- Dry-run switch (`dryRun` body flag) for the first live trial.

## Open points to verify before building
- Does Import new brand's CFS export load (`/load`) work server-side with no browser/staff step for Urban Deco?
- Run time: the stock sync + this step must fit the 120 minute GitHub job limit and Render memory.
- Collections: publish automatically (they must be published to show) or leave unpublished.
