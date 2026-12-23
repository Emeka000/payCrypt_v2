#!/usr/bin/env node
/**
 * scripts/check-bundle-size.js
 *
 * Checks that the Vite production build respects the size budget defined in
 * BUNDLE_BUDGET below.  Run after `npm run build`.
 *
 * Checks two things:
 *   1. Per-chunk raw (pre-gzip) budgets in BUNDLE_BUDGET.
 *   2. Gzipped budgets in GZIP_BUDGET: the initial JS loaded by index.html
 *      (entry + statically preloaded chunks) and the total emitted JS.
 *
 * Exit codes:
 *   0 — all chunks within budget
 *   1 — one or more chunks exceed their budget
 *
 * Usage:
 *   npm run build && node scripts/check-bundle-size.js
 */

import fs from "fs";
import path from "path";
import zlib from "zlib";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.join(__dirname, "..", "dist", "assets");
const INDEX_HTML = path.join(__dirname, "..", "dist", "index.html");

/**
 * Gzipped budgets in bytes. Lazy route chunks (Dashboard, Auth, Admin, ...)
 * count toward `total` but not `initial`.
 */
const GZIP_BUDGET = {
  initial: 250 * 1024,
  total: 500 * 1024,
};

/**
 * Size budget in bytes (before gzip).
 *
 * ┌─────────────────┬──────────────────────────────────────────────────┐
 * │ Chunk pattern   │ Max size (bytes)                                 │
 * ├─────────────────┼──────────────────────────────────────────────────┤
 * │ vendor-react    │ 200 kB  (React 18 + ReactDOM)                   │
 * │ vendor-router   │  80 kB  (react-router-dom)                      │
 * │ vendor-charts   │ 300 kB  (recharts + d3 internals)               │
 * │ vendor-stellar  │ 500 kB  (Stellar SDK is large)                  │
 * │ vendor-forms    │  80 kB  (react-hook-form + yup)                 │
 * │ vendor-qr       │  30 kB                                          │
 * │ vendor-utils    │  40 kB  (dayjs + luxon)                         │
 * │ vendor-ui       │  30 kB  (react-hot-toast)                       │
 * │ index (shell)   │ 100 kB  (app shell + routes)                    │
 * └─────────────────┴──────────────────────────────────────────────────┘
 *
 * Individual route chunks are not budgeted individually; they are covered by
 * the gzipped total in GZIP_BUDGET.
 */
const BUNDLE_BUDGET = [
  { pattern: /vendor-react/,   maxBytes: 200 * 1024 },
  { pattern: /vendor-router/,  maxBytes:  80 * 1024 },
  { pattern: /vendor-charts/,  maxBytes: 300 * 1024 },
  { pattern: /vendor-stellar/, maxBytes: 500 * 1024 },
  { pattern: /vendor-forms/,   maxBytes:  80 * 1024 },
  { pattern: /vendor-qr/,      maxBytes:  30 * 1024 },
  { pattern: /vendor-utils/,   maxBytes:  40 * 1024 },
  { pattern: /vendor-ui/,      maxBytes:  30 * 1024 },
  { pattern: /^index/,         maxBytes: 100 * 1024 },
];

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} kB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function gzipSize(filePath) {
  return zlib.gzipSync(fs.readFileSync(filePath), { level: 9 }).length;
}

/** Chunk file names that index.html loads before first render (entry + modulepreload). */
function initialChunkFiles() {
  const html = fs.readFileSync(INDEX_HTML, "utf8");
  const refs = [...html.matchAll(/(?:src|href)="\/?assets\/([^"]+\.js)"/g)];
  return new Set(refs.map((m) => m[1]));
}

if (!fs.existsSync(DIST_DIR)) {
  console.error(`[bundle-size] dist/assets not found. Run 'npm run build' first.`);
  process.exit(1);
}

if (!fs.existsSync(INDEX_HTML)) {
  console.error(`[bundle-size] dist/index.html not found. Run 'npm run build' first.`);
  process.exit(1);
}

const jsFiles = fs.readdirSync(DIST_DIR).filter((f) => f.endsWith(".js"));
const initialFiles = initialChunkFiles();
let failed = false;

if (initialFiles.size === 0) {
  console.error("[bundle-size] No entry chunks referenced from dist/index.html.");
  process.exit(1);
}

console.log("\nBundle size report\n" + "─".repeat(60));

let totalGzip = 0;
let initialGzip = 0;

for (const file of jsFiles.sort()) {
  const filePath = path.join(DIST_DIR, file);
  const size = fs.statSync(filePath).size;
  const gzip = gzipSize(filePath);
  const budget = BUNDLE_BUDGET.find((b) => b.pattern.test(file));

  totalGzip += gzip;
  if (initialFiles.has(file)) initialGzip += gzip;

  if (budget) {
    const over = size > budget.maxBytes;
    const icon = over ? "✗" : "✓";
    const msg = over
      ? ` (OVER BUDGET: max ${formatBytes(budget.maxBytes)})`
      : ` (budget: ${formatBytes(budget.maxBytes)})`;
    console.log(`  ${icon} ${file.padEnd(45)} ${formatBytes(size)}${msg}`);
    if (over) failed = true;
  } else {
    // Route-level lazy chunk — informational only
    console.log(`  · ${file.padEnd(45)} ${formatBytes(size)}`);
  }
}

for (const file of initialFiles) {
  if (!fs.existsSync(path.join(DIST_DIR, file))) {
    console.error(`[bundle-size] index.html references missing chunk: ${file}`);
    process.exit(1);
  }
}

console.log("─".repeat(60));

const gzipChecks = [
  { label: "initial JS (gzip)", size: initialGzip, max: GZIP_BUDGET.initial },
  { label: "total JS (gzip)", size: totalGzip, max: GZIP_BUDGET.total },
];

for (const check of gzipChecks) {
  const over = check.size > check.max;
  const icon = over ? "✗" : "✓";
  const msg = over
    ? ` (OVER BUDGET: max ${formatBytes(check.max)})`
    : ` (budget: ${formatBytes(check.max)})`;
  console.log(`  ${icon} ${check.label.padEnd(45)} ${formatBytes(check.size)}${msg}`);
  if (over) failed = true;
}

console.log("─".repeat(60));
if (failed) {
  console.error("\n[bundle-size] ✗ One or more chunks exceed their size budget.");
  process.exit(1);
} else {
  console.log("\n[bundle-size] ✓ All budgeted chunks are within limits.");
}
