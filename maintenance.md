# ACT Master — Operations & Maintenance Runbook

Internal reference for keeping **ACT Master** running reliably for 10+ years with minimal maintenance.  
**Security note:** Never commit raw API keys, passwords, webhook secrets, or `CRON_SECRET` values into this file or repository.

---

## 1. System Overview & Key Locations

| Component | Host / Location | Purpose |
| :--- | :--- | :--- |
| **Frontend PWA** | GitHub Pages (`advanced-concrete.github.io/ACT/`) | Static HTML/CSS/JS PWA (`manifest.json` `id: "./"`, `scope: "./"`, plus maskable adaptive icons). All 7 third-party libraries vendored in `/vendor/` + compiled `tailwind.min.css` (zero runtime CDNs). Heavy HEIC decoders (`heic-to.js`, `heic2any.min.js`) lazy-load on demand via `actConvertHeicToJpegBlob()`. |
| **Backend & Storage** | Supabase (`vvrhtbhpzkvslwqrhsam.supabase.co`) | PostgreSQL DB, 5 **private** Storage buckets (`receipts`, `forms`, `company-documents`, `daily-log-photos`, `time-punch-photos` — all `Public = OFF`, served via signed URLs), RPCs, `pg_cron`. |
| **AI / OCR Proxy** | Edge Function: `gemini-proxy` | Server-side Gemini proxy for Receipt OCR, PDF form field mapping, and Blueprint AI Callout Scanning (multi-model retry waterfall; zero Gemini API keys stored on client devices). |
| **Blueprints Source** | Dropbox (`/Current Jobs`) via Edge Function: `dropbox-proxy` | Read-only server-proxied OAuth connection configured under **Admin → Cloud, Sage & OCR Tools → Dropbox Blueprints Setup**. Shared callout links (`blueprint_callout_links`), manual measurements (`blueprint_measure_*`), and scan tracking (`blueprint_scanned_pages`) sync via Supabase and cache offline in IndexedDB (`ProDrawOfflineDB`). |
| **Calendar Feeds** | Edge Function: `calendar-proxy` | Authenticated server-side ICS/Google/iCloud calendar fetcher with 10-minute server cache, HTTP `429` backoff, and `force_refresh` support. |
| **Email Proxy** | Edge Function: `email-proxy` | Authenticated server-side email forwarder for completed Field Form PDFs (reads `EMAIL_WEBHOOK_URL` from Supabase Secrets; browser clients never call Google Apps Script directly). |
| **Scheduled Cleanup** | Edge Function: `receipts-cleanup` | Weekly purge via Storage API: `receipts` > 24 months (clears `statement_lines.receipt_image` while keeping accounting rows indefinitely), `time-punch-photos` > 12 months, and `daily-log-photos` > 36 months. |
| **Push Alerts** | Edge Function: `send-receipt-alerts` | Scheduled missing-receipt Web Push notifications every 15 minutes (skips closed months in `receipt_month_closeouts`, paired with in-app Missing Receipts popup). |
| **Sage 300 CRE Sync** | Office PC Windows Task Scheduler | Pushes Employees, Jobs, and Standard Cost Codes every 15 minutes into Supabase (`sync_status.id = 'sage'`). |

---

## 2. Shipping an App Update (CI-Verified Zero-Downtime Release)

Every CSS/JS module shares one unified release tag (`APP_VERSION`) so phones and iPads never run mismatched files, and GitHub Actions (`.github/workflows/deploy.yml`, with SHA-pinned Actions and an explicit `_site/` runtime allowlist) verifies everything before publishing:

1. Edit and save your modified `.js` / `.css` / `index.html` files on a feature branch (never push untested changes straight to `main`).
2. Run syntax checks and the automated regression suite locally:
   ```bash
   for f in *.js; do node --check "$f"; done
   node tests/run-tests.js
   ```
3. In **`sw.js`**, bump `APP_VERSION` (format `YYYY.MM.DD-N`, e.g., `2026.12.29-1` → `2026.12.30-1`).
4. In **`index.html`**, update all 19 `?v=` tags (`tailwind.min.css`, `styles.css`, and all 17 root `.js` scripts) to match `sw.js` `APP_VERSION` (CI also enforces sync and verifies every `sw.js` precache entry exists inside `_site/`).
5. Merge via Pull Request to `main`. Online devices atomically precache the new release (validating HTML version match before swapping caches), remove old shell caches, and display **"Update Ready — Tap to Refresh"**.
   - **Always bump `?v=` even on single-file hotfixes:** GitHub Pages caches unchanged `?v=` URLs for up to 10 minutes; bumping `APP_VERSION` forces immediate atomic delivery.
   - **Vendor Cache:** Current vendor cache is `VENDOR_CACHE = 'act-vendor-v2'` (bumped when switching `vendor/pdf*.min.js` to Mozilla legacy UMD builds). Leave `VENDOR_CACHE` untouched unless upgrading a library inside `/vendor/`.
   - **CI Runtime & Action Pin Cadence (10-Year Hygiene):** Review pinned GitHub Action commit SHAs annually and plan the Node.js runtime upgrade in `.github/workflows/deploy.yml` before Node 24 LTS EOL (**April 2028**).

---

## 3. Core Security & Reliability RPCs

| RPC Function | Purpose |
| :--- | :--- |
| `public.act_get_pto_ledger(p_session_token)` | Computes exact all-time PTO `worked_hours`, per-entry tiered `accrued_hours`, and `used_hours` server-side in Postgres (eliminates 180-day client window drift and Year-5 retroactive tier doubling). |
| `public.act_log_client_error(p_session_token, p_entries)` | Authenticated, size-capped, rate-limited (30 rows / 5 min per employee) client crash logger deriving `employee_id`/`user_name`/`user_role` strictly server-side. |
| `public.act_verify_kiosk_pin_v2(p_session_token, p_employee_id, p_pin)` | Authenticated 4–6 digit non-SSN Kiosk PIN verifier (Supervisor/PM/Admin sessions only — never Crew) with atomic `FOR UPDATE` 5-attempt / 15-minute per-employee lockout (smoothly honors legacy SSN-4 only until an Admin sets `kiosk_pin_hash`). |
| `public.act_admin_set_kiosk_pin(...)` / `act_admin_unlock_kiosk_pin(...)` | Admin-only RPCs wired into **Admin → Employees & Cards → Edit → Kiosk PIN Security** to assign custom 4–6 digit PINs, generate random 6-digit PINs, or clear a lockout immediately. |
| `public.act_check_usage_and_alert()` | Daily `pg_cron` telemetry check that alerts admins via `email-proxy` (using Vault `act_cron_secret`) if Postgres DB size or Storage bucket bytes approach plan limits. |

---

## 4. Rotating Secrets & Updating AI Models (Zero App Redeploy)

Manage all server secrets in **Supabase Dashboard → Edge Functions → Secrets**.  
*(All 6 Edge Functions — `gemini-proxy`, `dropbox-proxy`, `calendar-proxy`, `email-proxy`, `send-receipt-alerts`, and `receipts-cleanup` — run with **Verify JWT = OFF** because they verify custom `x-fieldops-code` + `act_validate_session` or timing-safe `x-cron-secret` headers directly.)*

| Secret Name | Where to Update | When to Change |
| :--- | :--- | :--- |
| `GEMINI_API_KEY` | Google AI Studio (Paid-tier project) → Supabase Secrets | Key rotation or billing account change. Verify via **Admin → Cloud, Sage & OCR Tools → OCR Proxy Status → Test Server OCR Connection**. |
| `GEMINI_STRICT_MODEL` / `GEMINI_OCR_MODELS` | Supabase Secrets (single model / comma-separated list) | Controls the `auto`/`fast` tier and strict receipt OCR model waterfall. Takes effect immediately—no Git commit needed. |
| `GEMINI_ACCURATE_MODEL` / `GEMINI_FALLBACK_MODELS` | Supabase Secrets | Controls the Admin-selectable `accurate` Blueprint Vision tier and fallback waterfall. Client UI sends durable tier aliases (`auto`, `fast`, `accurate`) instead of hardcoded model names. |
| `EMAIL_WEBHOOK_URL` | Supabase Secrets (Google Apps Script `.../exec` URL) | Used server-side by `email-proxy` (recipient domains intentionally unrestricted so crew/PMs can copy customers & personal emails). Never exposed to client browsers or `localStorage`. |
| `CRON_SECRET` | **Both** Supabase Edge Function Secrets **and** Supabase Vault (`act_cron_secret`) | Must match in both places or `send-receipt-alerts`, `receipts-cleanup`, and daily usage alerts via `email-proxy` return HTTP `401`. |
| `FIELDOPS_SHOP_CODE` | Supabase Secrets + `app-core.js` + DB `has_valid_shop_code()` | Only rotate if the shop code is compromised (update all three together). |
| `RECEIPT_RETENTION_MONTHS` | Supabase Secrets (default: `24`) | Controls `receipts` bucket photo retention (`time-punch-photos` defaults to `12` months; `daily-log-photos` defaults to `36` months). |

---

## 5. Vendored Library & 10-Year Browser Compatibility Policy

- **PDF.js (`vendor/pdf.min.js` + `vendor/pdf.worker.min.js`, v3.11.174 Legacy UMD):**
  - **Why pinned to v3.11.174 Legacy Build:** v3.11.174 is the final classic `<script>` UMD release of PDF.js. Both files use Mozilla's official `pdfjs-dist@3.11.174/legacy/build` bundle with a tiny feature-detected ES2022 compatibility shim (`Array`/`String`/`TypedArray.prototype.at` and `structuredClone`) prepended so older/budget Android WebViews and legacy iOS 14–15 Safari devices open PDFs without `SyntaxError` or missing-method crashes.
  - **Security mitigation (CVE-2024-4367):** Every `pdfjsLib.getDocument(...)` callsite across ACT (`blueprints.js`, `documents.js`, `pdf-forms.js`, `receipts-engine.js`) enforces `isEvalSupported: false` — verified on every PR by `tests/run-tests.js`.
  - **Future upgrade path:** Only migrate to PDF.js v4.x/v5.x ESM once all active field tablets/phones run iOS 17.4+ / Chrome 119+ and `index.html` moves to `<script type="module">` bootstrapping (bumping `VENDOR_CACHE` to `act-vendor-v3`).
- **Clickjacking & Optional HTTP Security Headers:**
  - `index.html` enforces a tightened `<meta>` CSP (`connect-src` restricted to Supabase + temporary Dropbox file download links only) plus an early `<head>` frame-busting guard.
  - Because GitHub Pages does not support custom HTTP response headers (`frame-ancestors`), fronting a custom domain with **Cloudflare Free Tier** Transform Rules (`X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`) can be added anytime without touching app code.

---

## 6. Automated Background Jobs & Data Retention

| Job Name (`cron.job`) | Schedule (UTC) | What It Does |
| :--- | :--- | :--- |
| `act-missing-receipt-alerts` | `*/15 * * * *` | Calls `send-receipt-alerts` using Vault secret `act_cron_secret` (skips closed months in `receipt_month_closeouts`). |
| `act_weekly_maintenance_cleanup` | `0 3 * * 0` (Sun 3:00 AM) | Deletes `app_error_logs` > 90 days, expired/revoked `app_sessions` > 7 days, and `cron.job_run_details` > 30 days. |
| `act_weekly_receipt_image_cleanup` | `5 3 * * 0` (Sun 3:05 AM) | Calls `receipts-cleanup` to purge expired Storage photos (`receipts` > 24m, `time-punch-photos` > 12m, `daily-log-photos` > 36m) and clear expired DB image URLs. |
| `act_prune_app_error_logs_daily` | `15 3 * * *` (Daily 3:15 AM) | Enforces 90-day age TTL and a 50,000-row hard cap on `public.app_error_logs` so client error bursts can never bloat Postgres. |
| `act_usage_alert_daily` | `0 13 * * *` (Daily 1:00 PM) | Runs `public.act_check_usage_and_alert()` to monitor Postgres DB size and Storage bucket bytes and email admins via `email-proxy` (`act_cron_secret`) if thresholds are exceeded. |
| `act_sage_sync_health_hourly` | `20 * * * *` (Hourly at :20) | Runs `public.act_check_sage_sync_health()` to email admins via `email-proxy` if `sync_status.id = 'sage'` fails or is >4h stale during M–F Central business hours (deduped every 6h, plus automatic RECOVERED notice). |

**Retention & Storage Security Policy:**
- **Storage Bucket Per-Operation RLS (`_can_mutate_act_storage` / `_can_access_company_doc_storage`):** All 5 buckets (`forms`, `receipts`, `company-documents`, `daily-log-photos`, `time-punch-photos`) enforce least-privilege per-operation rules (e.g., `forms/templates/*` Admin-only; `forms/completed/*` append-only with Admin-only delete; `receipts` reconciled/bank-statement images immutable to non-admins; `time-punch-photos` delete Supervisor/PM/Admin-only and never `Locked` entries).
- **Accounting & Timekeeping DB Rows** (`statement_lines`, `time_entries`, `job_time_entries`, `form_submissions`): Retained indefinitely in PostgreSQL.
- **Client Error Logs (`app_error_logs`):** Auto-pruned daily (90-day TTL + 50,000-row cap) and weekly via `pg_cron` (or manually via **Admin → System Health → Prune >90d**). Every client error now stamps `context.appVersion` so old-tab errors are immediately distinguishable from the live release.
- **Live Receipt Photos (`receipts` bucket):** Auto-pruned after **24 months**.
- **Timecard Verification Photos (`time-punch-photos` bucket):** Auto-pruned after **12 months**.
- **Daily Field Log Photos (`daily-log-photos` bucket):** Auto-pruned after **36 months**.
- **7-Year IRS Audit Archive:** Export monthly via **Admin → Credit Card Receipts → Export Sage / CSV → Full Audit ZIP Binder** and file in the office accounting archive share.
- **Off-Supabase Storage Backup (`forms` & `company-documents`):** Supabase Pro daily backups protect PostgreSQL rows only (not Storage binary objects). Use the zero-dependency incremental backup CLI [`scripts/backup-storage.mjs`](scripts/backup-storage.mjs) quarterly (or via Office PC Task Scheduler) to maintain an additive, SHA-256 verified local archive:
  ```powershell
  # Windows PowerShell (Office PC — never commit SUPABASE_SERVICE_ROLE_KEY)
  $env:SUPABASE_SERVICE_ROLE_KEY = "<paste-service-role-key>"
  node scripts/backup-storage.mjs --out "D:\ACT-Backups\Storage"
  # Optional preview without writing files:
  node scripts/backup-storage.mjs --out "D:\ACT-Backups\Storage" --dry-run
  ```
- **Deferred Phase D Cleanup (Scheduled Jan 19, 2027):** Once all active field devices have rolled past `v2026.12.28-4`, revoke legacy direct `INSERT` on `public.app_error_logs`, delete the legacy `app_settings` `email_webhook_url` row, drop legacy 2-arg `act_verify_kiosk_pin`, and remove `statement_lines` from `supabase_realtime`.

---

## 7. Routine Admin Checklist

- **Monthly (After Credit Card Closeout — 5 min):**
  1. Open **Admin → Credit Card Receipts → Statement Reconciler** and review the 5-bucket KPI cards (`Matched / Complete`, `Filled / Unlinked`, `Linked / Missing`, `Unmatched Stmts`, `Unmatched Images`).
  2. Open **Admin → Credit Card Receipts → Export Sage / CSV**, select the closed month (`All Lines` scope to record month closeout), and download the **Full Audit ZIP Binder**.
  3. File the ZIP into your 7-year accounting archive folder.
- **Quarterly (5 min):**
  1. Open **Supabase Dashboard → Usage** to verify Database size, Storage GB, Egress, and Edge Function invocations are comfortably within plan limits.
  2. Run `node scripts/backup-storage.mjs --out "<office-backup-folder>"` to incrementally mirror permanent `forms` and `company-documents` PDFs off Supabase.
  3. Spot-check **SQL Editor** for recent `app_error_logs` spikes:
     ```sql
     select module, context->>'appVersion' as app_ver, count(*) from public.app_error_logs
     where occurred_at > now() - interval '30 days'
     group by 1, 2 order by 3 desc;
     ```
- **Employee Onboarding / Offboarding:**
  - **Onboarding:** Assign a dedicated 4–6 digit non-SSN Kiosk PIN via **Admin → Employees & Cards → Edit → Kiosk PIN Security** (`Generate 6-Digit PIN` or custom PIN).
  - **Offboarding (Immediate):** Open **Admin → Employees & Cards → Edit → Set Inactive**. Immediately revokes all active sessions (`app_sessions`), blocks Kiosk PINs, and blocks Edge Function calls while preserving all historical receipts, forms, and time cards.

---

## 8. Troubleshooting & Recovery

- **Employee Locked Out of Kiosk Mode (5 Failed PIN Attempts):**
  - Open **Admin → Employees & Cards → Edit → Kiosk PIN Security → Clear Lockout** (or assign/generate a fresh 4–6 digit PIN, which also clears the lockout immediately).
- **App Stuck on "Signing you back in..." After a Push:**
  - Query the latest client errors in **Supabase → SQL Editor**:
    ```sql
    select occurred_at, context->>'appVersion' as app_ver, module, message, stack
    from public.app_error_logs
    order by occurred_at desc
    limit 10;
    ```
  - Run `node tests/run-tests.js` and `node tests/smoke-browser.mjs .`, fix any regression, and bump `APP_VERSION` in `sw.js` and `index.html`.
- **Red/Amber "Sage 300 CRE Sync Overdue / Failed" Banner or Email Alert:**
  - Check the office PC running the Sage sync Task Scheduler job: confirm it is powered on, online, and inspect the script log, trigger one manual run, and click **Refresh** in **Admin → Cloud, Sage & OCR Tools → Supabase & Sage Sync** (hourly monitor will send an automatic `[ACT Sage Sync RECOVERED]` email once healthy).
- **Receipt OCR or Blueprint AI Callout Scan Fails:**
  - Open **Admin → Cloud, Sage & OCR Tools → OCR Proxy Status → Test Server OCR Connection**.
  - `401/403`: verify `GEMINI_API_KEY` in Supabase Secrets and confirm Paid billing is active in Google AI Studio.
  - `404` or repeated `503`: update `GEMINI_STRICT_MODEL` / `GEMINI_OCR_MODELS` / `GEMINI_ACCURATE_MODEL` / `GEMINI_FALLBACK_MODELS` in Supabase Secrets to current GA Gemini models.
- **Crew Phone Stuck on Old UI Version:**
  - Tap **"Update Ready — Tap to Refresh"** if shown, or force-close and reopen the PWA online. Worst case: clear site data for `advanced-concrete.github.io` and sign back in.
- **Dropbox Blueprints Disconnected:**
  - Open **Admin → Cloud, Sage & OCR Tools → Dropbox Blueprints Setup**, run **Step 1: Open Dropbox & Get Code**, paste the authorization code, and click **Connect**.
- **Cron Job Verification (SQL Editor):**
  ```sql
  -- Check last 10 HTTP cron responses (send-receipt-alerts, receipts-cleanup, usage & Sage alerts)
  select status_code, content, created from net._http_response order by created desc limit 10;

  -- Check recent pg_cron execution status
  select jobid, status, return_message, end_time from cron.job_run_details order by end_time desc limit 10;
  ```
- **Database & Storage Backup / Restore:**
  - Automated daily PostgreSQL backups are managed under **Supabase Dashboard → Database → Backups**. Restore from Point-in-Time Recovery (Pro) or the latest daily snapshot if accidental bulk corruption occurs.
  - Permanent Storage bucket files (`forms`, `company-documents`) are archived off-Supabase via `scripts/backup-storage.mjs` (plus monthly Audit ZIP Binders for `receipts`).
