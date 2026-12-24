#!/usr/bin/env node
/* ============================================================================
 *  scripts/build.js
 *
 *  Build / convert helper for the IG-Post-Latex repo. Jobs:
 *
 *    0. ONE STEP for Instagram: compile a post, export upload-ready JPEGs,
 *       and check every slide
 *         node scripts/build.js ig <name> [--hd]
 *         -> pdf-to-images/<name>/slide-01.jpg, slide-02.jpg, ...
 *         1080x1350 px (exactly 4:5); --hd gives 2160x2700 px.
 *
 *    1. Compile ONE post to PDF        -> pdfs/<name>.pdf
 *         node scripts/build.js compile <name>
 *         e.g. node scripts/build.js compile 45
 *              node scripts/build.js compile Posted-IG/16-imo-2022-p4
 *              node scripts/build.js compile Posted-Twitter/01
 *
 *    2. Compile the NEWEST post (highest leading number) to PDF
 *         node scripts/build.js compile-latest [--dir Posted-IG]
 *
 *    3. Convert a PDF's pages to PNG images
 *         node scripts/build.js to-images <pdf>
 *         -> pdf-to-images/<pdf-basename>/page-1.png, page-2.png, ...
 *         e.g. node scripts/build.js to-images pdfs/45.pdf
 *
 *  Posts are body-only fragments (no \documentclass / \begin{document}); this
 *  script wraps the chosen post with preamble.tex in a throwaway driver and
 *  runs pdflatex from the repo root so every relative path resolves exactly as
 *  it does for main.tex.
 *
 *  External tools (must be on PATH in the runtime environment):
 *    - pdflatex   (TeX Live / MiKTeX)  -> compile
 *    - pdftoppp / pdftoppm (poppler)   -> to-images
 *      (set PDFTOPPM env var to override the binary name/path)
 *
 *  No third-party npm dependencies; pure Node stdlib so it drops into any
 *  webapp/back-end without an install step.
 * ========================================================================== */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const POST_DIRS = ['Posted-IG', 'Posted-Twitter'];
const PDF_OUT_DIR = path.join(REPO_ROOT, 'pdfs');
const IMG_OUT_DIR = path.join(REPO_ROOT, 'pdf-to-images');

/* ---------------------------------------------------------------- helpers -- */

function die(msg) {
  console.error(`error: ${msg}`);
  process.exit(1);
}

function which(bin) {
  const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', [bin]);
  return probe.status === 0;
}

// Leading integer of a post filename, e.g. "16-imo-2022-p4" -> 16, "45" -> 45.
// Returns null when the name does not start with a number.
function leadingNumber(name) {
  const m = path.basename(name).match(/^(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

// Resolve a user-supplied post reference to an absolute .tex path.
//   "45"                           -> Posted-IG/45 - Iran MO 2018 Round 1.tex
//   "45 - Iran MO 2018 Round 1"    -> same
//   "Posted-Twitter/01"            -> that exact file
//   "Posted-IG/45 - Iran MO 2018 Round 1.tex" -> as given
function resolvePost(ref) {
  const withTex = ref.endsWith('.tex') ? ref : `${ref}.tex`;

  // 1. Exact match (relative to repo root or absolute).
  const exact = path.resolve(REPO_ROOT, withTex);
  if (fs.existsSync(exact)) return exact;

  // 2. Bare name inside each posts directory (exact filename match).
  for (const dir of POST_DIRS) {
    const p = path.join(REPO_ROOT, dir, path.basename(withTex));
    if (fs.existsSync(p)) return p;
  }

  // 3. Numeric prefix match: "45" finds "45 - Iran MO 2018 Round 1.tex".
  //    The ref must be purely numeric (or numeric + space/dash suffix).
  const base = path.basename(ref.replace(/\.tex$/, ''));
  const numMatch = base.match(/^(\d+)/);
  if (numMatch) {
    const n = numMatch[1]; // e.g. "45"
    const prefix = new RegExp(`^${n}[^0-9]`);
    for (const dir of POST_DIRS) {
      const abs = path.join(REPO_ROOT, dir);
      if (!fs.existsSync(abs)) continue;
      const found = fs.readdirSync(abs)
        .filter((f) => f.endsWith('.tex') && prefix.test(f))
        // Prefer canonical post (shorter name, no "(Old)" / "Draff")
        .sort((a, b) => a.length - b.length);
      if (found.length > 0) return path.join(abs, found[0]);
    }
  }

  die(`could not find post "${ref}" (looked in ${POST_DIRS.join(', ')})`);
}

// Find the newest post in `dir` by highest leading number. Ties (e.g.
// "18 - Ketaksamaan Sederhana.tex" and "18 - Ketaksamaan Sederhana (Old).tex")
// resolve to the shortest name, so the canonical post wins over drafts/old versions.
function findLatestPost(dir) {
  const abs = path.join(REPO_ROOT, dir);
  if (!fs.existsSync(abs)) die(`directory not found: ${dir}`);

  const numbered = fs
    .readdirSync(abs)
    .filter((f) => f.endsWith('.tex') && leadingNumber(f) !== null)
    .map((f) => ({ file: f, n: leadingNumber(f) }));

  if (numbered.length === 0) die(`no numbered .tex posts in ${dir}`);

  const maxN = Math.max(...numbered.map((x) => x.n));
  const tied = numbered.filter((x) => x.n === maxN).map((x) => x.file);

  const chosen = tied.sort((a, b) => a.length - b.length)[0];

  return path.join(abs, chosen);
}

/* --------------------------------------------------------------- compile --- */

// opts.quiet: hide the pdflatex output (the error is still shown on failure).
// Returns { outPdf, log, starts }: `starts[k]` is the page on which the k-th
// planned slide (the parts separated by \\newpage) begins.
function compile(postPath, opts = {}) {
  if (!which('pdflatex')) {
    die('pdflatex not found on PATH. Install TeX Live / MiKTeX to compile.');
  }

  // Driver name relative to repo root, without extension, for \input.
  const rel = path.relative(REPO_ROOT, postPath).replace(/\\/g, '/');
  const inputArg = rel.replace(/\.tex$/, '');
  const baseName = path.basename(postPath, '.tex');

  // Unique throwaway driver in the repo root (relative \input paths must
  // resolve from here, just like main.tex).
  const driverJob = `__build_${baseName}_${process.pid}`;
  const driverPath = path.join(REPO_ROOT, `${driverJob}.tex`);
  const driverBody =
    `\\input{preamble}\n` +
    `\\begin{document}\n` +
    `\\pagestyle{plain}\n` +
    // Log the page number right after each \newpage. \immediate leaves nothing
    // on the page, so the layout is identical to main.tex.
    `\\let\\igbuildnewpage\\newpage\n` +
    `\\renewcommand{\\newpage}{\\igbuildnewpage\\immediate\\write-1{IGSLIDE:\\the\\value{page}:}}\n` +
    `\\input{${inputArg}}\n` +
    `\\end{document}\n`;

  fs.writeFileSync(driverPath, driverBody);

  let pdflatexFailed = false;
  let log = '';
  try {
    // Two passes so cross-references / page geometry settle.
    for (let pass = 1; pass <= 2; pass++) {
      const res = spawnSync(
        'pdflatex',
        ['-interaction=nonstopmode', '-halt-on-error', `-jobname=${driverJob}`, driverPath],
        opts.quiet
          ? { cwd: REPO_ROOT, encoding: 'latin1', maxBuffer: 1 << 28 }
          : { cwd: REPO_ROOT, stdio: 'inherit' }
      );
      const logPath = path.join(REPO_ROOT, `${driverJob}.log`);
      if (fs.existsSync(logPath)) log = fs.readFileSync(logPath, 'latin1');
      if (res.status !== 0) {
        if (opts.quiet) {
          const at = log.search(/^!/m);
          console.error(at >= 0 ? log.slice(at, at + 1200) : log.slice(-1200));
        }
        pdflatexFailed = true;
        break;
      }
    }
  } finally {
    cleanupDriverArtifacts(driverJob);
  }

  const builtPdf = path.join(REPO_ROOT, `${driverJob}.pdf`);
  if (pdflatexFailed || !fs.existsSync(builtPdf)) {
    if (fs.existsSync(builtPdf)) fs.unlinkSync(builtPdf);
    die(`pdflatex failed for ${rel} (see log above)`);
  }

  fs.mkdirSync(PDF_OUT_DIR, { recursive: true });
  const outPdf = path.join(PDF_OUT_DIR, `${baseName}.pdf`);
  fs.renameSync(builtPdf, outPdf);

  console.log(`\n✔ compiled ${rel} -> ${path.relative(REPO_ROOT, outPdf)}`);
  const starts = [1];
  for (const m of log.matchAll(/IGSLIDE:(\d+):/g)) {
    // \maketitle calls \newpage on a still empty page; that starts nothing new.
    const page = parseInt(m[1], 10);
    if (page > starts[starts.length - 1]) starts.push(page);
  }
  return { outPdf, log, starts };
}

// Remove the throwaway driver and the per-job aux files it produced.
function cleanupDriverArtifacts(driverJob) {
  const exts = [
    '.tex', '.aux', '.log', '.out', '.toc', '.lof', '.lot', '.fls',
    '.fdb_latexmk', '.synctex.gz', '.bbl', '.blg', '.nav', '.snm', '.vrb',
  ];
  for (const ext of exts) {
    const f = path.join(REPO_ROOT, `${driverJob}${ext}`);
    if (fs.existsSync(f)) {
      try { fs.unlinkSync(f); } catch (_) { /* best effort */ }
    }
  }
}

/* -------------------------------------------------------------- to-images -- */

function toImages(pdfRef) {
  const pdftoppm = process.env.PDFTOPPM || 'pdftoppm';
  if (!which(pdftoppm)) {
    die(
      `${pdftoppm} not found on PATH. Install poppler-utils (provides pdftoppm) ` +
        `or set PDFTOPPM to its location.`
    );
  }

  const pdfPath = path.resolve(REPO_ROOT, pdfRef);
  if (!fs.existsSync(pdfPath)) die(`pdf not found: ${pdfRef}`);

  const base = path.basename(pdfPath, '.pdf');
  const outDir = path.join(IMG_OUT_DIR, base);
  fs.mkdirSync(outDir, { recursive: true });

  // pdftoppm writes <prefix>-N.png (zero-padded). Emit to a temp prefix, then
  // rename to page-1.png, page-2.png, ... with no zero padding.
  const dpi = process.env.PDF_DPI || '200';
  const tmpPrefix = path.join(outDir, '__tmp_page');
  const res = spawnSync(
    pdftoppm,
    ['-png', '-r', dpi, pdfPath, tmpPrefix],
    { stdio: 'inherit' }
  );
  if (res.status !== 0) die(`pdftoppm failed for ${pdfRef}`);

  const produced = fs
    .readdirSync(outDir)
    .filter((f) => f.startsWith('__tmp_page') && f.endsWith('.png'))
    .map((f) => ({
      file: f,
      n: parseInt(f.match(/-(\d+)\.png$/)?.[1] ?? '0', 10),
    }))
    .sort((a, b) => a.n - b.n);

  if (produced.length === 0) die('pdftoppm produced no pages');

  produced.forEach((p, i) => {
    const target = path.join(outDir, `page-${i + 1}.png`);
    fs.renameSync(path.join(outDir, p.file), target);
  });

  console.log(
    `✔ ${produced.length} page(s) -> ${path.relative(REPO_ROOT, outDir)}/page-1.png ...`
  );
  return outDir;
}

/* --------------------------------------------------------- ig (one step) -- */

const IG_API_MAX = 10; // images per carousel through the official API
const IG_APP_MAX = 20; // images per carousel in the Instagram app
const NEARLY_EMPTY = 0.25; // content ends in the top quarter of the slide
const GRID_CROP = 0.03125; // the 3:4 profile grid cuts this much per side of 4:5

// Bounding box of everything that is not background, as fractions of the page.
// Reads a binary PGM (P5), so no image library is needed.
function contentBox(pgmPath) {
  const buf = fs.readFileSync(pgmPath);
  const head = buf.toString('latin1', 0, 64).match(/^P5\s+(\d+)\s+(\d+)\s+(\d+)\s/);
  if (!head) return null;
  const w = +head[1];
  const h = +head[2];
  const px = buf.subarray(head[0].length);

  // Background = most common grey level.
  const hist = new Array(256).fill(0);
  for (let i = 0; i < w * h; i++) hist[px[i]]++;
  const bg = hist.indexOf(Math.max(...hist));

  let top = h, bottom = -1, left = w, right = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (Math.abs(px[y * w + x] - bg) > 40) {
        if (y < top) top = y;
        if (y > bottom) bottom = y;
        if (x < left) left = x;
        if (x > right) right = x;
      }
    }
  }
  if (bottom < 0) return null; // blank page
  return { top: top / h, bottom: (bottom + 1) / h, left: left / w, right: (right + 1) / w };
}

function ig(postPath, { hd = false } = {}) {
  const pdftoppm = process.env.PDFTOPPM || 'pdftoppm';
  if (!which(pdftoppm)) {
    die(`${pdftoppm} not found on PATH. Install poppler (macOS: brew install poppler).`);
  }

  const { outPdf, log, starts } = compile(postPath, { quiet: true });
  const outDir = path.join(IMG_OUT_DIR, path.basename(outPdf, '.pdf'));
  fs.mkdirSync(outDir, { recursive: true });
  // Drop slides of a previous run, so a shorter post leaves no stale image.
  for (const f of fs.readdirSync(outDir)) {
    if (/^slide-\d+\.jpg$/.test(f)) fs.unlinkSync(path.join(outDir, f));
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-'));
  const run = (args) => {
    const r = spawnSync(pdftoppm, args, { stdio: 'inherit' });
    if (r.status !== 0) die('pdftoppm failed');
  };
  const listing = (ext) =>
    fs
      .readdirSync(tmp)
      .filter((f) => f.endsWith(ext))
      .map((f) => ({ f: path.join(tmp, f), n: +f.match(/-(\d+)\.\w+$/)[1] }))
      .sort((a, b) => a.n - b.n)
      .map((x) => x.f);

  let boxes = [];
  let files = [];
  try {
    // Exact pixel size: a dpi value rounds to 1339x1674, slightly off 4:5.
    const [w, h] = hd ? [2160, 2700] : [1080, 1350];
    run(['-jpeg', '-jpegopt', 'quality=95', '-scale-to-x', `${w}`, '-scale-to-y', `${h}`,
      outPdf, path.join(tmp, 's')]);
    run(['-gray', '-scale-to-x', '432', '-scale-to-y', '540', outPdf, path.join(tmp, 'g')]);
    boxes = listing('.pgm').map(contentBox);
    files = listing('.jpg').map((f, i) => {
      const target = path.join(outDir, `slide-${String(i + 1).padStart(2, '0')}.jpg`);
      fs.copyFileSync(f, target);
      return target;
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const total = files.length;
  const warn = [];

  starts.forEach((from, k) => {
    const to = k + 1 < starts.length ? starts[k + 1] - 1 : total;
    if (to > from) {
      warn.push(`bagian ke-${k + 1} meluber: tidak muat di 1 slide, jadinya slide ${from}-${to}`);
    }
  });
  boxes.forEach((b, i) => {
    if (!b) warn.push(`slide ${i + 1} kosong`);
    else if (b.bottom < NEARLY_EMPTY) {
      warn.push(`slide ${i + 1} hampir kosong (isi cuma ${Math.round(b.bottom * 100)}% dari atas)`);
    } else if (b.bottom > 0.985) warn.push(`slide ${i + 1} mentok atau terpotong di bawah`);
  });
  if (boxes[0] && (boxes[0].left < GRID_CROP || boxes[0].right > 1 - GRID_CROP)) {
    warn.push('slide 1: ada isi di tepi kiri/kanan yang terpotong di grid profil (3:4)');
  }
  const seen = new Set();
  for (const m of log.matchAll(/Overfull \\hbox \(([\d.]+)pt too wide\)[^\n]*?lines? (\d+)/g)) {
    if (+m[1] > 5 && !seen.has(m[2])) {
      seen.add(m[2]);
      warn.push(`baris ${m[2]}: isi kelebaran ${Math.round(+m[1])}pt, keluar margin kanan`);
    }
  }
  if (total > IG_APP_MAX) warn.push(`${total} slide, batas aplikasi Instagram ${IG_APP_MAX}`);
  else if (total > IG_API_MAX) warn.push(`${total} slide, batas upload lewat API ${IG_API_MAX}`);

  console.log(`✔ ${total} slide -> ${path.relative(REPO_ROOT, outDir)}/slide-01.jpg ...`);
  if (warn.length === 0) console.log('✔ semua slide aman');
  else warn.forEach((x) => console.log(`⚠ ${x}`));
  return outDir;
}

/* ------------------------------------------------------------------- cli --- */

function usage() {
  console.log(`Usage:
  node scripts/build.js ig <name> [--hd]          Post -> upload-ready JPEGs + slide check
  node scripts/build.js ig-latest [--hd]          Same, for the newest post in Posted-IG
  node scripts/build.js compile <name>            Compile one post -> pdfs/<name>.pdf
  node scripts/build.js compile-latest [--dir D]  Compile newest post (default Posted-IG)
  node scripts/build.js to-images <pdf>           PDF -> pdf-to-images/<name>/page-N.png

Examples:
  node scripts/build.js compile 45
  node scripts/build.js compile Posted-Twitter/01
  node scripts/build.js compile-latest
  node scripts/build.js compile-latest --dir Posted-Twitter
  node scripts/build.js to-images pdfs/45.pdf

Env:
  PDF_DPI   raster resolution for to-images (default 200)
  PDFTOPPM  path/name of the pdftoppm binary (default "pdftoppm")`);
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);

  switch (cmd) {
    case 'ig': {
      const ref = rest.find((a) => !a.startsWith('--'));
      if (!ref) die('ig needs a post name (e.g. "45")');
      ig(resolvePost(ref), { hd: rest.includes('--hd') });
      break;
    }
    case 'ig-latest': {
      const latest = findLatestPost('Posted-IG');
      console.log(`latest post: ${path.basename(latest)}`);
      ig(latest, { hd: rest.includes('--hd') });
      break;
    }
    case 'compile': {
      if (!rest[0]) die('compile needs a post name (e.g. "45")');
      compile(resolvePost(rest[0]));
      break;
    }
    case 'compile-latest': {
      const dirFlag = rest.indexOf('--dir');
      const dir = dirFlag !== -1 ? rest[dirFlag + 1] : 'Posted-IG';
      const latest = findLatestPost(dir);
      console.log(`latest post in ${dir}: ${path.basename(latest)}`);
      compile(latest);
      break;
    }
    case 'to-images': {
      if (!rest[0]) die('to-images needs a pdf path (e.g. "pdfs/45.pdf")');
      toImages(rest[0]);
      break;
    }
    case 'help':
    case '--help':
    case '-h':
    case undefined:
      usage();
      break;
    default:
      console.error(`unknown command: ${cmd}\n`);
      usage();
      process.exit(1);
  }
}

main();
