#!/usr/bin/env node
'use strict';

/**
 * ACT Master — Incremental Off-Supabase Storage Backup CLI (Zero Dependencies)
 *
 * Supabase Pro daily database backups protect PostgreSQL rows only; they do NOT
 * back up binary files stored in Supabase Storage buckets. Run this script
 * quarterly (or monthly via Windows Task Scheduler on the Office PC) to keep an
 * additive, checksum-verified local mirror of permanent PDFs & company documents.
 *
 * Features:
 *   - Zero npm dependencies (uses built-in Node 20+/22+/24+ fetch, fs, crypto)
 *   - Incremental: skips unchanged files using manifest + local byte-size check
 *   - Atomic writes (.tmp -> rename) + SHA-256 verification recorded in manifest
 *   - Additive archive: never deletes local copies when remote files are deleted
 *
 * Environment Variables:
 *   SUPABASE_SERVICE_ROLE_KEY  (required — never commit this key!)
 *   SUPABASE_URL               (optional — defaults to ACT production project)
 *   BACKUP_BUCKETS             (optional — defaults to "forms,company-documents")
 *   BACKUP_DIR                 (optional — defaults to "./act-storage-backup")
 *
 * Examples:
 *   SUPABASE_SERVICE_ROLE_KEY="eyJ..." node scripts/backup-storage.mjs --out "D:\ACT-Backups\Storage"
 *   SUPABASE_SERVICE_ROLE_KEY="eyJ..." node scripts/backup-storage.mjs --buckets forms,company-documents,receipts --dry-run
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DEFAULT_SUPABASE_URL = 'https://vvrhtbhpzkvslwqrhsam.supabase.co';
const DEFAULT_BUCKETS = ['forms', 'company-documents'];
const PAGE_LIMIT = 100;
const REQUEST_TIMEOUT_MS = 30000;

function parseArgs(argv) {
  const opts = {
    outDir: process.env.BACKUP_DIR || path.resolve(process.cwd(), 'act-storage-backup'),
    buckets: (process.env.BACKUP_BUCKETS || DEFAULT_BUCKETS.join(','))
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    dryRun: false,
    help: false
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--out' && argv[i + 1]) {
      opts.outDir = path.resolve(argv[++i]);
    } else if (arg === '--buckets' && argv[i + 1]) {
      opts.buckets = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    }
  }
  return opts;
}

function encodeStoragePath(objectPath) {
  return String(objectPath)
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function safeLocalPath(rootDir, bucket, objectPath) {
  const parts = String(objectPath || '')
    .split('/')
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .map((seg) => seg.replace(/[<>:"|?*\x00-\x1f]/g, '_'));
  const target = path.resolve(rootDir, bucket, ...parts);
  const bucketRoot = path.resolve(rootDir, bucket);
  if (!target.startsWith(bucketRoot + path.sep)) {
    throw new Error(`Refusing unsafe object path: ${objectPath}`);
  }
  return target;
}

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function listBucketObjectsRecursive(baseUrl, serviceKey, bucket, prefix = '') {
  const files = [];
  let offset = 0;

  while (true) {
    const res = await fetchWithTimeout(`${baseUrl}/storage/v1/object/list/${encodeURIComponent(bucket)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`
      },
      body: JSON.stringify({
        prefix,
        limit: PAGE_LIMIT,
        offset,
        sortBy: { column: 'name', order: 'asc' }
      })
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`List ${bucket}/${prefix} failed (HTTP ${res.status}): ${errText.slice(0, 200)}`);
    }

    const batch = await res.json();
    if (!Array.isArray(batch) || batch.length === 0) break;

    for (const item of batch) {
      if (!item || !item.name || item.name === '.emptyFolderPlaceholder') continue;
      const fullPath = prefix ? `${prefix}/${item.name}` : item.name;
      // Supabase returns folders with id === null and metadata === null
      if (item.id === null && !item.metadata) {
        const nested = await listBucketObjectsRecursive(baseUrl, serviceKey, bucket, fullPath);
        files.push(...nested);
      } else {
        files.push({
          bucket,
          path: fullPath,
          updatedAt: item.updated_at || item.created_at || '',
          size: Number(item.metadata?.size) || 0,
          etag: String(item.metadata?.eTag || item.metadata?.etag || ''),
          mimetype: String(item.metadata?.mimetype || '')
        });
      }
    }

    if (batch.length < PAGE_LIMIT) break;
    offset += PAGE_LIMIT;
  }

  return files;
}

async function downloadObjectToFile(baseUrl, serviceKey, bucket, objectPath, destPath) {
  const url = `${baseUrl}/storage/v1/object/authenticated/${encodeURIComponent(bucket)}/${encodeStoragePath(objectPath)}`;
  const res = await fetchWithTimeout(url, {
    method: 'GET',
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`
    }
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Download ${bucket}/${objectPath} failed (HTTP ${res.status}): ${errText.slice(0, 200)}`);
  }

  const bytes = Buffer.from(await res.arrayBuffer());
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, bytes);
  fs.renameSync(tmpPath, destPath);

  return { bytesWritten: bytes.length, sha256 };
}

function loadManifest(manifestPath) {
  try {
    if (fs.existsSync(manifestPath)) {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.files && typeof parsed.files === 'object') {
        return parsed;
      }
    }
  } catch {}
  return { version: 1, lastRunAt: null, files: {} };
}

function saveManifest(manifestPath, manifest) {
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  const tmpPath = `${manifestPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, manifestPath);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      'Usage: SUPABASE_SERVICE_ROLE_KEY=... node scripts/backup-storage.mjs [--out DIR] [--buckets forms,company-documents] [--dry-run]'
    );
    return;
  }

  const baseUrl = String(process.env.SUPABASE_URL || DEFAULT_SUPABASE_URL).replace(/\/+$/, '');
  const serviceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!serviceKey) {
    console.error('Error: SUPABASE_SERVICE_ROLE_KEY environment variable is required.');
    process.exit(2);
  }
  if (!opts.buckets.length) {
    console.error('Error: At least one bucket must be specified via --buckets or BACKUP_BUCKETS.');
    process.exit(2);
  }

  const manifestPath = path.join(opts.outDir, 'backup-manifest.json');
  const manifest = loadManifest(manifestPath);

  console.log(`ACT Storage Backup (${opts.dryRun ? 'DRY RUN' : 'LIVE'})`);
  console.log(`  Project: ${baseUrl}`);
  console.log(`  Buckets: ${opts.buckets.join(', ')}`);
  console.log(`  Target:  ${opts.outDir}\n`);

  const stats = { scanned: 0, downloaded: 0, skipped: 0, failed: 0, downloadedBytes: 0 };

  for (const bucket of opts.buckets) {
    console.log(`[${bucket}] Scanning objects...`);
    let objects = [];
    try {
      objects = await listBucketObjectsRecursive(baseUrl, serviceKey, bucket);
    } catch (err) {
      stats.failed += 1;
      console.error(`  FAIL listing ${bucket}: ${err.message}`);
      continue;
    }

    console.log(`  Found ${objects.length} file(s).`);

    for (const obj of objects) {
      stats.scanned += 1;
      const key = `${bucket}/${obj.path}`;
      const destPath = safeLocalPath(opts.outDir, bucket, obj.path);
      const prev = manifest.files[key];

      let unchanged = false;
      if (prev && fs.existsSync(destPath)) {
        try {
          const st = fs.statSync(destPath);
          const sameSize = obj.size > 0 ? st.size === obj.size : st.size === prev.size;
          const sameMeta =
            (obj.etag && prev.etag && obj.etag === prev.etag) ||
            (obj.updatedAt && prev.updatedAt && obj.updatedAt === prev.updatedAt);
          if (sameSize && sameMeta) unchanged = true;
        } catch {}
      }

      if (unchanged) {
        stats.skipped += 1;
        continue;
      }

      if (opts.dryRun) {
        stats.downloaded += 1;
        stats.downloadedBytes += obj.size;
        console.log(`  [DRY RUN] Would download: ${key} (${obj.size} bytes)`);
        continue;
      }

      try {
        const { bytesWritten, sha256 } = await downloadObjectToFile(baseUrl, serviceKey, bucket, obj.path, destPath);
        manifest.files[key] = {
          bucket,
          path: obj.path,
          size: bytesWritten,
          updatedAt: obj.updatedAt,
          etag: obj.etag,
          mimetype: obj.mimetype,
          sha256,
          backedUpAt: new Date().toISOString()
        };
        stats.downloaded += 1;
        stats.downloadedBytes += bytesWritten;
        console.log(`  OK  ${key} (${(bytesWritten / 1024).toFixed(1)} KB)`);
      } catch (err) {
        stats.failed += 1;
        console.error(`  FAIL ${key}: ${err.message}`);
      }
    }
  }

  if (!opts.dryRun) {
    manifest.lastRunAt = new Date().toISOString();
    saveManifest(manifestPath, manifest);
  }

  const mb = (stats.downloadedBytes / 1048576).toFixed(2);
  console.log(
    `\nBackup summary: scanned=${stats.scanned}, downloaded=${stats.downloaded} (${mb} MB), skipped=${stats.skipped}, failed=${stats.failed}`
  );
  if (stats.failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal backup error:', err && err.stack ? err.stack : err);
  process.exit(1);
});
