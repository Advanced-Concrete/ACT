# ACT Master — Operations & Maintenance Runbook

Internal reference for keeping **ACT Master** running reliably for 10+ years with minimal maintenance.  
**Security note:** Never commit raw API keys, passwords, or `CRON_SECRET` values into this file or repository.

---

## 1. System Overview & Key Locations

| Component | Host / Location | Purpose |
| :--- | :--- | :--- |
| **Frontend PWA** | GitHub Pages (`advanced-concrete.github.io/ACT/`) | Static HTML/CSS/JS app; all 7 third-party libraries vendored in `/vendor/` + local versioned `tailwind.min.css` (zero runtime CDNs). Heavy HEIC decoders (`heic-to.js`, `heic2any.min.js`) are lazy-loaded on demand via `actConvertHeicToJpegBlob()`. |
| **Backend & Storage** | Supabase (`vvrhtbhpzkvslwqrhsam.supabase.co`) | PostgreSQL DB, Storage buckets (`receipts`, `forms`, `company-documents`, `daily-log-photos`, `time-punch-photos`), Auth RPCs, `pg_cron` |
| **AI / OCR Proxy** | Supabase Edge Function: `gemini-proxy` | Server-side Gemini proxy for Receipt OCR, PDF form field mapping, and Blueprint AI Callout Scanning (multi-model retry waterfall; zero Gemini API keys stored on client devices) |
| **Blueprints Source** | Dropbox (`/Current Jobs`) via Edge Function: `dropbox-proxy` | Read-only server-proxied OAuth connection configured under **Admin → Cloud, Sage & OCR Tools → Dropbox Blueprints Setup**. Shared callout links (`blueprint_callout_links`, including centered custom `detail_title` pills on manual links) and first-open scan tracking (`blueprint_scanned_pages`) sync via Supabase and cache offline in IndexedDB. |
| **Scheduled Cleanup** | Supabase Edge Function: `receipts-cleanup` | Weekly purge of receipt photos older than 24 months via Storage API (keeps `statement_lines` accounting rows intact) |
| **Push Alerts** | Supabase Edge Function: `send-receipt-alerts` | Scheduled missing-receipt notifications every 15 minutes (paired with in-app persistent Missing Receipts popup on open/resume) |
| **Sage 300 CRE Sync** | Office PC: `[FILL IN PC NAME]` • Task: `[FILL IN TASK SCHEDULER NAME / SCRIPT PATH]` | Pushes Employees, Jobs, and 39 Standard Cost Codes every 15 minutes into Supabase (`sync_status.id = 'sage'`) |
| **Email Webhook** | Google Apps Script URL (stored in `app_settings.email_webhook_url`) | Silently emails completed PDF field forms to Job PMs / office |

---

## 2. Shipping an App Update (10-Second Release Process)

Every CSS/JS module shares one unified release tag so phones and iPads never run mismatched files:

1. Edit and save your modified `.js` / `.css` / `index.html` files.
2. Run a quick syntax check on any edited `.js` file before committing:
   ```bash
   node --check blueprints.js ui-shell.js
   ```
3. In **`sw.js`**, bump `APP_VERSION` (format `YYYY.MM.DD-N`, e.g., `2026.12.09-2` → `2026.12.09-3`).
4. In **`index.html`**, run **Find & Replace All** on the old `?v=` string (updates `tailwind.min.css`, `styles.css`, and all 17 `.js` scripts — 19 versioned shell files total).
5. Commit modified JS/CSS files before (or together with) `index.html` and `sw.js` to `main`. Online devices precache the new bundle, delete the old shell cache, and display **"Update Ready — Tap to Refresh"**.
   - **Always bump `?v=` even on single-file hotfixes:** GitHub Pages caches unchanged `?v=` URLs for up to 10 minutes; bumping the tag forces immediate delivery.
   - **Vendor Cache:** Leave `VENDOR_CACHE` (`act-vendor-v1`) untouched unless you upgrade a file inside `/vendor/`.

---

## 3. Rotating Secrets & Updating AI Models (Zero App Redeploy)

Manage all server secrets in **Supabase Dashboard → Edge Functions → Secrets**.  
*(All 4 Edge Functions — `gemini-proxy`, `dropbox-proxy`, `send-receipt-alerts`, and `receipts-cleanup` — run with **Verify JWT = OFF** because they verify custom `x-fieldops-code` + `act_validate_session` or `x-cron-secret` headers directly.)*

| Secret Name | Where to Update | When to Change |
| :--- | :--- | :--- |
| `GEMINI_API_KEY` | Google AI Studio (Paid-tier project) → Supabase Secrets | Key rotation or billing account change. Verify afterward via **Admin → Cloud, Sage & OCR Tools → OCR Proxy Status → Test Server OCR Connection**. |
| `GEMINI_OCR_MODELS` | Supabase Secrets (comma-separated, e.g. `gemini-4-hydrogen,gemini-3.8-flash,gemini-4-neon`) | When Google deprecates a model or changes pricing/availability for strict receipt OCR. Takes effect immediately—no Git commit needed. |
| `GEMINI_FALLBACK_MODELS` | Supabase Secrets | Fallback chain for Blueprint AI Callout Scanning, PDF form field mapping, and non-strict vision calls. |
| `CRON_SECRET` | **Both** Supabase Edge Function Secrets **and** Supabase Vault (`act_cron_secret`) | Must match in both places or `send-receipt-alerts` and `receipts-cleanup` will return HTTP `401`. |
| `FIELDOPS_SHOP_CODE` | Supabase Secrets + `app-core.js` + DB `has_valid_shop_code()` | Only rotate if the shop code is compromised (requires updating all three together). |
| `RECEIPT_RETENTION_MONTHS` | Supabase Secrets (default: `24`) | Only if changing the live Storage retention window for receipt photos. |

---

## 4. Automated Background Jobs & Data Retention

| Job Name (`cron.job`) | Schedule (UTC) | What It Does |
| :--- | :--- | :--- |
| `act-missing-receipt-alerts` | `*/15 * * * *` | Calls `send-receipt-alerts` using Vault secret `act_cron_secret` |
| `act_weekly_maintenance_cleanup` | `0 3 * * 0` (Sun 3:00 AM) | Deletes `app_error_logs` > 90 days, expired/revoked `app_sessions` > 7 days, and `cron.job_run_details` > 30 days |
| `act_weekly_receipt_image_cleanup` | `5 3 * * 0` (Sun 3:05 AM) | Calls `receipts-cleanup` to delete `receipts` bucket images > 24 months and clear their `statement_lines.receipt_image` URLs |

**Retention Policy:**
- **Accounting & Timekeeping DB Rows** (`statement_lines`, `time_entries`, `job_time_entries`, `form_submissions`): Retained indefinitely in PostgreSQL.
- **Live Receipt Photos (`receipts` bucket):** Auto-pruned after **24 months**.
- **7-Year IRS Audit Archive:** Saved monthly off-Supabase at `[FILL IN ARCHIVE FOLDER PATH, e.g., \\Server\Accounting\Credit Cards\YYYY\YYYY-MM\]`.

---

## 5. Routine Admin Checklist

- **Monthly (After Credit Card Closeout — 5 min):**
  1. Open **Admin → Credit Card Receipts → Statement Reconciler** and review the 5-bucket KPI cards (`Matched / Complete`, `Filled / Unlinked`, `Linked / Missing`, `Unmatched Stmts`, `Unmatched Images`).
  2. Open **Admin → Credit Card Receipts → Export Sage / CSV**, select the closed month, and download the **Full Audit ZIP Binder** (Sage CSV, tie-out summary TXT, searchable PDF, and raw JPEGs).
  3. File the ZIP into the 7-year archive folder.
- **Quarterly (5 min):**
  1. Open **Supabase Dashboard → Usage** to verify Database size, Storage GB, and Edge Function invocations are well within plan limits.
  2. Spot-check **SQL Editor** for recent `app_error_logs` spikes:
     ```sql
     select module, count(*) from app_error_logs
     where created_at > now() - interval '30 days'
     group by 1 order by 2 desc;
     ```
- **Employee Offboarding (Immediate):**
  1. Open **Admin → Employees & Cards → Edit → Set Inactive**.
  2. Immediately revokes all active sessions (`app_sessions`), blocks Kiosk PINs, and blocks `gemini-proxy` calls while preserving all historical receipts, forms, and time cards.

---

## 6. Troubleshooting & Recovery

- **App Stuck on "Signing you back in..." After a Push:**
  - Query the latest client errors in **Supabase → SQL Editor**:
    ```sql
    select created_at, module, message, stack
    from public.app_error_logs
    order by created_at desc
    limit 10;
    ```
  - If a `SyntaxError` appears, run `node --check` on the recently edited file, commit the fix, and **bump `?v=`** in `index.html` and `sw.js` so devices do not wait 10 minutes on GitHub Pages' cache.
- **Red/Amber "Sage 300 CRE Sync Overdue / Failed" Banner on Admin Pages:**
  - Check the office PC (`[FILL IN PC NAME]`): confirm it is powered on, running the Task Scheduler job, and online.
  - Inspect the sync script log, trigger one manual run, and click **Refresh** in **Admin → Cloud, Sage & OCR Tools → Supabase & Sage Sync**.
- **Receipt OCR or Blueprint AI Callout Scan Fails:**
  - Open **Admin → Cloud, Sage & OCR Tools → OCR Proxy Status → Test Server OCR Connection**.
  - If `401/403`: verify `GEMINI_API_KEY` in Supabase Secrets and confirm Paid billing is active in Google AI Studio.
  - If `404` or repeated `503`: update `GEMINI_OCR_MODELS` / `GEMINI_FALLBACK_MODELS` in Supabase Secrets to current GA Gemini models.
  - **Partial Blueprint Tile Warning** (e.g., *"Bottom-Left tile(s) failed"*): `blueprints.js` automatically retries each quadrant once and skips marking the page complete if any quadrant still fails. Tap **Re-Scan Links** (Admin) to retry the sheet cleanly.
- **iPadOS Standalone (Home Screen) Top Bar / Liquid Glass Overlap:**
  - `ui-shell.js` detects iPadOS standalone mode (`act-ipad-standalone`) and enforces a minimum `--act-safe-top` clearance (`38px`) on the header, drawer, modals, and Blueprints Full Screen (`bp-focus-fullscreen`), paired with `apple-mobile-web-app-status-bar-style: black-translucent` in `index.html`.
  - If a future iPadOS update increases the Liquid Glass / window-control bar height, raise the `38px` floor on `html.act-ipad-standalone` in `ui-shell.js` and bump `?v=`.
- **Custom Menu Order / Startup Page Reset (Per Device):**
  - Open **Menu → Edit** (next to `FEATURES`) and tap **Reset** to restore default menu ordering and startup page for the signed-in user on that device.
- **Crew Phone Stuck on Old UI Version:**
  - Tap **"Update Ready — Tap to Refresh"** if shown, or force-close and reopen the PWA online. Worst case: clear site data for `advanced-concrete.github.io` and sign back in.
- **Dropbox Blueprints Disconnected:**
  - Open **Admin → Cloud, Sage & OCR Tools → Dropbox Blueprints Setup**, run **Step 1: Open Dropbox & Get Code**, paste the authorization code, and click **Connect**.
- **Cron Job Verification (SQL Editor):**
  ```sql
  -- Check last 10 HTTP cron responses (send-receipt-alerts & receipts-cleanup)
  select status_code, content, created from net._http_response order by created desc limit 10;

  -- Check recent pg_cron execution status
  select jobid, status, return_message, end_time from cron.job_run_details order by end_time desc limit 10;
  ```
- **Database Backup & Restore:**
  - Automated daily PostgreSQL backups are managed under **Supabase Dashboard → Database → Backups**. Restore from Point-in-Time Recovery (Pro) or the latest daily snapshot if accidental bulk corruption occurs.
