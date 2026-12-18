# Plan: SEO renaming of products and collections (e.g. Milan to Monaco)

## How future imports stay renamed
- The team uploads an Excel: type (range or model), brand, old name, new name. It is saved in the store as a "name book", like the brand list.
- Range (Milan): matched on the CFS range name of each incoming product, plus the brand.
- Model (Diego, Boden): matched on the whole word "Diego" in the CFS title, plus brand and product type. A new colour has a new CFS ID, so IDs alone cannot catch it.
- Brand Import applies the name book before creating: title, description, URL, SEO fields, metafields, photo alt text, new collection names.
- SKUs and CFS IDs stay as they are, so stock sync and duplicate checks keep working.
- A "Check names" scan finds old names added by hand or by another route.

## How titles are rewritten (templates for now)
- Not a word swap. Each title and description is rebuilt from product facts: new name, type, material, colour, size, seats, key feature.
- Facts come from the Shopify product, its metafields and the CFS Froogle feed. Nothing is invented.
- A different template per product type. You approve or edit the result before it goes live.
- The writer is one separate part, so AI can replace templates later without rebuilding the rest.

## AI or templates
- AI is better for SEO: varied, natural text that reads less like CFS, and it copes with messy or missing facts.
- AI downsides: needs an API key and billing, can state a wrong fact so every draft needs checking, and output varies between runs.
- Templates: free, instant, predictable. But titles look alike, descriptions repeat, and each new product type needs template work.
- AI cost per 1,000 products, assuming about 2,000 tokens in and 900 out each:
- Claude Haiku 5.5: about $0.65 (half that with overnight batch).
- Claude Sonnet 5.5: about $13 (batch $6.50). My pick if you move to AI.
- Claude Opus 5.5: about $26 (batch $13).
- These are estimates. Allow 2 to 3 times for rewrites and retries. The smallest credit purchase is $5.
- My advice: AI (Sonnet) is worth it at this price. Templates are fine to start, as you chose.

## Switching from templates to AI
- Both writers take the same input (product facts and new name) and return the same fields: title, description, SEO title, SEO description, photo alt text.
- The writer is async from the start, so adding AI calls changes nothing around it.
- One setting picks the writer: templates (default) or AI. Switching means adding the AI writer file and an API key.
- Preview, checks (old name gone, new name present, length), approval, apply and undo are shared by both.
- Each draft records which writer made it. After a switch, you can regenerate unapproved or chosen products and compare.
- The team judges templates on the Milan test before any wider run.

## Build order
1. Audit (read only): list every place each old name appears on the live store, including menus, theme text and banner images.
2. Name book and Excel upload, with clash checks (new name already in use, one word matching two ranges).
3. Preview screen and Excel export: old and new side by side, editable, approve per product.
4. Apply with backup and undo. Test on Milan only first.
5. Collections and menus: title, description, URL, SEO fields. Internal tags stay, so collection rules do not break.
6. Hook into Brand Import, then add the "Check names" scan.

## Risks and limits
- Changing URLs gets 301 redirects, but rankings can still dip for a few weeks. Export Search Console figures first.
- Text baked into images, and hardcoded theme text, must be fixed by hand or with theme access.
- The connected Shopify store is the dev store, so the live audit runs through the app's own connection.

## Decided and waiting
- Decided: URLs change, with 301 redirects. Templates for now.
- Waiting: the team's sample Excel, which you will share.

## Status (2026-12-18)
- Built on branch feature/seo-rename, not committed: name list upload, template writer, preview, apply, undo, Brand Import hook. Page: /rename.html.
- Tested against a fake store only (node test/rename.test.js). Never run on the live store.
- Descriptions are a new intro and fact list, followed by the old text with names swapped.
- Reads the team's sample sheet (26 Humz Milan products, Milan to Rio plus 7 chair names). Products are matched by CFS Product Id.
- Still to do: confirm the chair renames apply to stand-alone chairs, then a dry run on Milan.
