// The git material the model reads instead of running git itself (it has no
// shell): OUT/pr.diff, OUT/commits.txt and, for increment tiers, OUT/increment.diff.
// git runs here through execFileSync argument arrays, never a shell.
import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { git, parseUnifiedDiff, prDiffText } from './diff.mjs';
import { withholdDiff } from './withheld.mjs';
import { redactTerms } from './redact.mjs';

export const MAX_DIFF = 1.5 * 1024 * 1024;
const MAX_COMMITS = 200 * 1024;
const INCREMENT_TIERS = new Set(['incremental', 'incremental-new-links', 'light', 'base-drift']);

export function capText(text, max) {
  const buf = Buffer.from(String(text ?? ''));
  if (buf.length <= max) return String(text ?? '');
  const kept = buf.subarray(0, max).toString('utf8').replace(/�+$/, '');
  const more = buf.length - Buffer.byteLength(kept);
  return `${kept}\n[truncated: ${more} more bytes not shown; read the changed files directly]\n`;
}

// prDiffText uses --text so no .gitattributes in the PR can hide a file's diff, which also
// dumps real binaries whole: a few rebuilt PDFs push the code past MAX_DIFF. A file is
// elided only when its extension is a binary format AND its blob holds a NUL byte in the
// first 8000 bytes (git's own test, run on the blob, so attributes play no part); a NUL
// slipped into a code or config file never hides it.
const BINARY_EXTENSIONS = new Set(['.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tif', '.tiff', '.zip', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.jar', '.xlsx', '.xls', '.docx', '.doc', '.pptx', '.ppt', '.woff', '.woff2', '.ttf', '.otf', '.eot', '.mp3', '.mp4', '.mov', '.wav', '.sqlite', '.db', '.bin']);

function blobIsBinary(sha, path, cwd) {
  try {
    const buf = execFileSync('git', ['cat-file', 'blob', `${sha}:${path}`], { cwd, maxBuffer: 512 * 1024 * 1024 });
    return buf.subarray(0, 8000).includes(0);
  } catch {
    return false;
  }
}

export function elideBinary(text, { baseSha, headSha, cwd }) {
  return String(text ?? '')
    .split(/(?=^diff --git )/m)
    .map((chunk) => {
      if (!chunk.startsWith('diff --git ')) return chunk;
      const [f] = parseUnifiedDiff(chunk);
      if (!f) return chunk;
      const [sha, path] = f.status === 'D' ? [baseSha, f.oldFile] : [headSha, f.file];
      if (!BINARY_EXTENSIONS.has(extname(path ?? '').toLowerCase()) || !blobIsBinary(sha, path, cwd)) return chunk;
      return `${chunk.slice(0, chunk.indexOf('\n'))}\n[binary file changed: content not shown]\n`;
    })
    .join('');
}

function attempt(fn, what) {
  try {
    return { text: fn(), ok: true };
  } catch {
    return { text: `[${what} unavailable]\n`, ok: false };
  }
}

// Returns { prDiff, prDiffTruncated }: whether pr.diff holds the real diff
// (not the "unavailable" stand-in) and whether it was cut at MAX_DIFF. facts
// records both so publish can label the review partial.
export function writeMaterial(out, { baseSha, headSha, tier, incrementText = '', cwd }) {
  const pr = attempt(() => elideBinary(prDiffText(baseSha, headSha, cwd), { baseSha, headSha, cwd }) || '[no changes]\n', 'pr diff');
  writeFileSync(join(out, 'pr.diff'), capText(redactTerms(pr.ok ? withholdDiff(pr.text) : pr.text), MAX_DIFF));
  const log = attempt(() => git(['log', '--no-color', '--format=%h %s', `${baseSha}..${headSha}`], cwd) || '[no commits]\n', 'commit list');
  writeFileSync(join(out, 'commits.txt'), capText(redactTerms(log.text), MAX_COMMITS));
  const incPath = join(out, 'increment.diff');
  if (INCREMENT_TIERS.has(tier)) {
    writeFileSync(incPath, capText(redactTerms(withholdDiff(incrementText)) || '[no changes in this PR\'s files since the last reviewed commit]\n', MAX_DIFF));
  } else {
    rmSync(incPath, { force: true });
  }
  return { prDiff: pr.ok, prDiffTruncated: pr.ok && Buffer.byteLength(String(pr.text)) > MAX_DIFF };
}
