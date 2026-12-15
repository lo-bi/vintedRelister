# Vinted Relister (Safe Transactional Fork)

Adds a **Relist** button on Vinted member wardrobe pages to safely republish active items across Vinted country domains without risking permanent deletion of your listing.

## What It Does
- Injects a **Relist** button below active **Bump / Booster** buttons (skipping sold/disabled items).
- **Safe Create-First Workflow:**
  1. Fetches and validates full editable listing details (refusing sold, reserved, closed, or incomplete listings).
  2. Saves a local backup snapshot in `chrome.storage.local` before making any changes.
  3. Downloads, re-encodes to clean JPEG (stripping EXIF and refreshing the image hash), and uploads **all** photos with retries — aborting cleanly if any photo fails.
  4. **Publishes the new listing FIRST** (`POST /api/v2/item_upload/items`), refreshing CSRF automatically on 401/403 token expiration.
  5. **Verifies the new listing exists and is active** on Vinted before touching the original item.
  6. **Deletes the original listing LAST** — and if deletion fails, keeps your new listing live with a one-click **Retry Delete Old Listing** button (zero data loss).

## Supported Domains
FR, DE, IT, ES, PT, NL, BE, PL, CZ, SK, HU, RO, BG, LT, LV, EE, GR, SI, HR, IE, AT, CH, DK, SE, NO, FI, CO.UK, COM. Images are fetched from `images*.vinted.net` and `images*.vinted.com`.

## Install (Opera GX / Chrome / Edge)
1. Open `opera://extensions` (or `chrome://extensions` / `edge://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select `D:\dev\projects\vintedRelister` (the folder containing `manifest.json`).
4. After edits, click **Reload** on the extension card and refresh your Vinted wardrobe tab.

## Permissions
- `webRequest`: observes outgoing Vinted API request headers per origin to capture fresh `x-csrf-token` and `x-anon-id` headers.
- `storage`: persists per-origin tokens and temporary relist backup snapshots.

## Testing
Run the automated test suite with Node.js:

```bash
npm test
```
