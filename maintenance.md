# ACT Master — Operations & Maintenance Runbook

Internal reference for keeping **ACT Master** running reliably for 10+ years with minimal maintenance.  
**Security note:** Never commit raw API keys, passwords, or `CRON_SECRET` values into this file or repository.

---

## 1. System Overview & Key Locations

| Component | Host / Location | Purpose |
| :--- | :--- | :--- |
| **Frontend PWA** | GitHub Pages (`advanced-concrete.github.io/ACT/`) | Static HTML/CSS/JS app; all 7 third-party libraries vendored in `/vendor/` + local `tailwind.min.css` (zero runtime CDNs) |
| **Backend & Storage** | Supabase (`vvrhtbhpzkvslwqrhsam.supabase.co`) | PostgreSQL DB, Storage buckets (`receipts`, `forms`, `company-documents`, `daily-log-photos`, `time-punch-photos`), Auth RPCs, `pg_cron` |
| **AI / OCR Proxy** | Supabase Edge Function: `gemini-proxy` | Server-side Gemini OCR & PDF field mapping (multi-model retry waterfall; keeps `GEMINI_API_KEY` off crew devices) |
| **Scheduled Cleanup** | Supabase Edge Function: `receipts-cleanup` | Weekly purge of receipt photos older than 24 months via Storage API (keeps `statement_lines` accounting rows intact) |
| **Push Alerts** | Supabase Edge Function: `send-receipt-alerts` | Scheduled missing-receipt notifications every 15 minutes |
| **Sage 300 CRE Sync** | Office PC: `[FILL IN PC NAME]` • Task: `[FILL IN TASK SCHEDULER NAME / SCRIPT PATH]` | Pushes Employees, Jobs, and 39 Standard Cost Codes every 15 minutes into Supabase (`sync_status.id = 'sage'`) |
| **Email Webhook** | Google Apps Script URL (stored in `app_settings.email_webhook_url`) | Emails completed PDF field forms to Job PMs / office |
| **Blueprints Source** | Dropbox (`/Current Jobs`) | Read-only server-proxied OAuth connection configured under **Admin → Dropbox Blueprints Setup** |

---

## 2. Shipping an App Update (10-Second Release Process)

Every JS/CSS module shares one unified release tag so phones never run mismatched files:

1. Edit and save your modified `.js` / `.css` / `index.html` files.
2. In **`sw.js`**, bump `APP_VERSION` (format `YYYY.MM.DD-N`, e.g., `2026.12.08-1` → `2026.12.09-1`).
3. In **`index.html`**, run **Find & Replace All** on the old `?v=` string (updates `styles.css` + all 17 `.js` scripts together).
4. Commit to `main`. Online devices automatically precache the new bundle, delete the old shell cache, and display **"Update Ready — Tap to Refresh"**.
   * *Note:* Leave `VENDOR_CACHE` (`act-vendor-v1`) untouched unless you upgrade a file inside `/vendor/`.

---

## 3. Rotating Secrets & Updating AI Models (Zero App Redeploy)

Manage all server secrets in **Supabase Dashboard → Edge Functions → Secrets**.  
*(All 3 Edge Functions run with **Verify JWT = OFF** because they verify custom `x-fieldops-code` + `act_validate_session` or `x-cron-secret` headers directly.)*

| Secret Name | Where to Update | When to Change |
| :--- | :--- | :--- |
| `GEMINI_API_KEY` | Google AI Studio (Paid-tier project) → Supabase Secrets | Key rotation or billing account change. Verify afterward via **Admin → OCR Proxy Status → Test Server OCR Connection**. |
| `GEMINI_OCR_MODELS` | Supabase Secrets (comma-separated, e.g. `gemini-4-hydrogen,gemini-3.8-flash,gemini-4-neon`) | When Google deprecates a model or changes pricing/availability. Takes effect immediately—no Git commit needed. |
| `GEMINI_FALLBACK_MODELS` | Supabase Secrets | Fallback list for PDF form mapping / non-strict calls. |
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
* **Accounting & Timekeeping DB Rows** (`statement_lines`, `time_entries`, `job_time_entries`, `form_submissions`): Retained indefinitely in PostgreSQL.
* **Live Receipt Photos (`receipts` bucket):** Auto-pruned after **24 months**.
* **7-Year IRS Audit Archive:** Saved monthly off-Supabase at `[FILL IN ARCHIVE FOLDER PATH, e.g., \\Server\Accounting\Credit Cards\YYYY\YYYY-MM\]`.

---

## 5. Routine Admin Checklist

* **Monthly (After Credit Card Closeout — 5 min):**
  1. Open **Admin → Credit Card Receipts → Export Sage / CSV**.
  2. Select the closed month and download **Full Audit ZIP Binder** (contains Sage CSV, tie-out summary TXT, searchable Adobe Reader PDF, and raw JPEGs).
  3. File the ZIP into the 7-year archive folder.
* **Quarterly (5 min):**
  1. Open **Supabase Dashboard → Usage** to verify Database size, Storage GB, and Edge Function invocations are well within plan limits.
  2. Spot-check **SQL Editor** for recent `app_error_logs` spikes (`select module, count(*) from app_error_logs where created_at > now() - interval '30 days' group by 1 order by 2 desc;`).
* **Employee Offboarding (Immediate):**
  1. Open **Admin → Employees & Cards → Edit → Set Inactive**.
  2. Immediately revokes all active sessions (`app_sessions`), blocks Kiosk PINs, and blocks OCR proxy calls while preserving all historical receipts, forms, and time cards.

---

## 6. Troubleshooting & Recovery

* **Red/Amber "Sage 300 CRE Sync Overdue / Failed" Banner on Admin Pages:**
  * Check the office PC (`[FILL IN PC NAME]`): confirm it is powered on, logged in/running the Task Scheduler job, and has internet access.
  * Inspect the sync script log and manually trigger one run; click **Refresh** in **Admin → Supabase & Sage Sync** to verify the green timestamp returns.
* **Receipt OCR Fails Consistently:**
  * Open **Admin → OCR Proxy Status → Test Server OCR Connection**.
  * If `401/403`: verify `GEMINI_API_KEY` in Supabase Secrets and confirm Paid billing is active in Google AI Studio.
  * If `404` or repeated `503`: update `GEMINI_OCR_MODELS` in Supabase Secrets to current GA Gemini models.
* **Crew Phone Stuck on Old UI Version:**
  * Tap **"Update Ready — Tap to Refresh"** if shown, or force-close and reopen the PWA online. Worst case: clear site data for `advanced-concrete.github.io` and sign back in.
* **Dropbox Blueprints Disconnected:**
  * Open **Admin → Dropbox Blueprints Setup**, run **Step 1: Open Dropbox & Get Code**, paste the authorization code, and click **Connect**.
* **Cron Job Verification (SQL Editor):**
  ```sql
  -- Check last 10 HTTP cron responses (send-receipt-alerts & receipts-cleanup)
  select status_code, content, created from net._http_response order by created desc limit 10;

  -- Check recent pg_cron execution status
  select jobid, status, return_message, end_time from cron.job_run_details order by end_time desc limit 10;
  ```
* **Database Backup & Restore:**
  * Automated daily PostgreSQL backups are managed under **Supabase Dashboard → Database → Backups**. Restore from Point-in-Time Recovery (Pro) or the latest daily snapshot if accidental bulk corruption occurs.
