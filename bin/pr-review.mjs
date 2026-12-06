#!/usr/bin/env node
// Consumer tooling for pr-review-kit. Run from the consumer repo's root.
//   local --base <sha> --head <sha> [--project <dir>] [--findings f.json] [--summary s.md]
//         [--inline i.json] [--show-private] [--assume-private-verified]
//         [--provider copilot [--model m] [--effort e]] [--title <PR title>]
//     Facts against the local repo (offline: no GitHub, no prior state), with
//     the project read from the base commit (or --project, a working copy of
//     .pr-review), then publish in dry-run mode. --provider copilot also runs
//     the review model through Copilot CLI (engine/copilot.mjs) in a throwaway
//     clone of the head; the token is COPILOT_TOKEN, else `gh auth token`, and
//     the CLI is COPILOT_BIN, else copilot on PATH; COPILOT_GHES_HOST=<host> uses a
//     GitHub Enterprise Server instance's own Copilot provider (offline). Replaying past PRs this way
//     compares a provider against the reviews they already had.
//     --title is the PR's title (default: the head commit's subject, which for
//     a PR whose last commit is a merge is "Merge branch ...").
//   learn --repo <owner/name>
//     The learning job without the model or the PR: collects trusted feedback
//     from GitHub (read-only; needs GH_TOKEN), applies it and prints the
//     learning PR body. Writes nothing to the repo or GitHub.
//   validate [--workflow <path>]
//     Checks .pr-review/ and the review workflow (see engine/validate.mjs).
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPublish } from '../engine/run-publish.mjs';
import { validateRepo } from '../engine/validate.mjs';

const ENGINE = fileURLToPath(new URL('../engine/', import.meta.url));

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) out._.push(a);
    else if (['--show-private', '--assume-private-verified'].includes(a)) out[a.slice(2)] = true;
    else out[a.slice(2)] = argv[++i];
  }
  return out;
}

const git = (a, cwd) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// The base commit's .pr-review, .claude and .github, as the base checkout would have them.
function baseCheckout(base, cwd, dir) {
  mkdirSync(dir, { recursive: true });
  for (const path of ['.pr-review', '.claude', '.github']) {
    try {
      const tar = execFileSync('git', ['archive', '--format=tar', base, path], { cwd, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024 });
      execFileSync('tar', ['-x', '-C', dir], { input: tar });
    } catch {
      // absent on the base commit
    }
  }
}

// The review model through Copilot CLI, as the action's Copilot step runs it,
// against a shared clone of the head (neutralize renames files; the user's
// checkout is never touched). Returns the step outcome.
function localCopilot({ cwd, tmp, head, base, baseDir, out, o }) {
  const clone = join(tmp, 'head');
  git(['clone', '-q', '--shared', '--no-checkout', cwd, clone], cwd);
  git(['-c', 'advice.detachedHead=false', 'checkout', '-q', head], clone);
  execFileSync('node', [join(ENGINE, 'neutralize.mjs'), clone], { stdio: 'inherit', env: { ...process.env, PR_REVIEW_PROVIDER: 'copilot' } });
  let token = process.env.COPILOT_TOKEN;
  if (!token) {
    process.stderr.write('pr-review: COPILOT_TOKEN is unset; using `gh auth token`, a broader token than Copilot needs (a fine-grained PAT with only Copilot Requests is safer)\n');
    try {
      token = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      throw new Error('--provider copilot needs COPILOT_TOKEN or a signed-in gh');
    }
  }
  const prompt = `Follow ${out}/REVIEW.md, then the project addendum .pr-review/REVIEW.md. OUT=${out}. Base ${base}, head ${head}. Your working directory is the repository root: a read-only copy of the PR head's tracked files, with no .git.`;
  const env = { PATH: process.env.PATH, OUT: out, COPILOT_WORK: join(tmp, 'copilot'), COPILOT_BIN: process.env.COPILOT_BIN || 'copilot', COPILOT_TOKEN: token, COPILOT_MODEL: o.model ?? '', COPILOT_EFFORT: o.effort ?? '', COPILOT_TIMEOUT_MINUTES: o['timeout-minutes'] ?? '', COPILOT_GHES_HOST: process.env.COPILOT_GHES_HOST ?? '', PR_REVIEW_PROMPT: prompt, PR_REVIEW_BASE: baseDir, GITHUB_OUTPUT: join(tmp, 'github-output') };
  process.stdout.write(`\n=== copilot review (${o.model || 'default model'}) ===\n`);
  try {
    execFileSync('node', [join(ENGINE, 'copilot.mjs'), 'review'], { cwd: clone, env, stdio: 'inherit' });
    return 'success';
  } catch {
    return 'failure';
  }
}

async function local(o) {
  const cwd = process.cwd();
  if (!o.base || !o.head) throw new Error('local needs --base <sha> and --head <sha>');
  const base = git(['rev-parse', `${o.base}^{commit}`], cwd);
  const head = git(['rev-parse', `${o.head}^{commit}`], cwd);
  const tmp = mkdtempSync(join(tmpdir(), 'pr-review-local-'));
  const baseDir = join(tmp, 'base');
  baseCheckout(base, cwd, baseDir);
  if (o.project) {
    // A working copy of the project (drafting knowledge before it is committed).
    const dest = join(baseDir, '.pr-review');
    rmSync(dest, { recursive: true, force: true });
    cpSync(o.project, dest, { recursive: true });
  }
  const out = join(tmp, 'out');
  const ghOut = join(tmp, 'github-output');
  writeFileSync(ghOut, '');
  const env = {
    ...process.env, OUT: out, STATE_FILE: join(tmp, 'snapshot', 'state.json'), GITHUB_OUTPUT: ghOut,
    BASE_SHA: base, HEAD_SHA: head, PR: o.pr ?? '0', REPO: 'local/local', PR_TITLE: o.title ?? git(['log', '-1', '--format=%s', head], cwd),
    PR_REVIEW_BASE: baseDir, PR_REVIEW_PUBLISH: baseDir, PR_REVIEW_OFFLINE: '1', GITHUB_STEP_SUMMARY: '',
    // As CI: facts and externals behave as for the provider being replayed.
    ...(o.provider ? { PR_REVIEW_PROVIDER: o.provider } : {}),
  };
  process.stdout.write(execFileSync('node', [join(ENGINE, 'facts.mjs')], { cwd, env, encoding: 'utf8' }));
  const tier = /tier=(\S+)/.exec(readFileSync(ghOut, 'utf8'))?.[1] ?? 'none';
  // External counterparts into the temp dir (PR_REVIEW_EXTERNAL_LOCAL maps dir → local path).
  if (tier !== 'none') process.stdout.write(execFileSync('node', [join(ENGINE, 'externals.mjs')], { cwd, env: { ...env, PR_REVIEW_EXTERNAL_ROOT: tmp }, encoding: 'utf8' }));
  try {
    process.stdout.write(`\n=== facts.md ===\n${readFileSync(join(out, 'facts.md'), 'utf8')}`);
  } catch {
    process.stdout.write(`\n=== facts.md ===\n(not written: tier ${tier})\n`);
  }
  let modelOutcome = null;
  if (o.provider === 'copilot' && tier !== 'none' && !o.findings) modelOutcome = localCopilot({ cwd, tmp, head, base, baseDir, out, o });
  else if (o.provider && o.provider !== 'copilot') throw new Error('--provider: only copilot runs locally');
  if (o.findings) {
    mkdirSync(out, { recursive: true });
    copyFileSync(o.findings, join(out, 'findings.json'));
    if (o.summary) copyFileSync(o.summary, join(out, 'summary.md'));
    else writeFileSync(join(out, 'summary.md'), '');
    if (o.inline) copyFileSync(o.inline, join(out, 'inline.json'));
  }
  const outcome = modelOutcome ?? (o.findings ? 'success' : tier === 'none' ? 'skipped' : 'failure');
  const executionFile = /execution_file=(\S+)/.exec(readFileSync(ghOut, 'utf8'))?.[1];
  await runPublish({ ...env, ACTION_OUTCOME: outcome, ...(executionFile ? { EXECUTION_FILE: executionFile } : {}) }, { dryRun: true, showPrivate: o['show-private'], assumePrivateVerified: o['assume-private-verified'] });
  process.stdout.write(`\n(local run: tier ${tier}, outcome ${outcome}; material in ${tmp})\n`);
}

function learn(o) {
  if (!o.repo || !process.env.GH_TOKEN) throw new Error('learn needs --repo <owner/name> and GH_TOKEN (e.g. GH_TOKEN=$(gh auth token))');
  const tmp = mkdtempSync(join(tmpdir(), 'pr-review-learn-'));
  const env = { ...process.env, REPO: o.repo, OUT: join(tmp, 'out'), LEARN_STATE: join(tmp, 'snapshot', 'learn.json'), PR_REVIEW_DRY_RUN: '1', GITHUB_OUTPUT: '' };
  const run = (cmd) => process.stdout.write(execFileSync('node', [join(ENGINE, 'learn/run-learn.mjs'), cmd], { cwd: process.cwd(), env, encoding: 'utf8' }));
  run('collect');
  run('apply');
  process.stdout.write(`\n(proposed files in ${join(tmp, 'out', 'bundle')})\n`);
}

async function main() {
  const o = args(process.argv.slice(2));
  const cmd = o._[0];
  if (cmd === 'local') return local(o);
  if (cmd === 'learn') return learn(o);
  if (cmd === 'validate') {
    const { errors, warnings } = validateRepo(process.cwd(), { workflow: o.workflow });
    for (const w of warnings) process.stdout.write(`warning: ${w}\n`);
    for (const e of errors) process.stdout.write(`error: ${e}\n`);
    process.stdout.write(errors.length ? `validate: ${errors.length} error(s)\n` : 'validate: ok\n');
    process.exitCode = errors.length ? 1 : 0;
    return;
  }
  process.stdout.write('usage: pr-review.mjs local --base <sha> --head <sha> [...] | learn --repo <owner/name> | validate [--workflow <path>]\n');
  process.exitCode = 2;
}

main().catch((err) => {
  process.stderr.write(`pr-review: ${err.message}\n`);
  process.exitCode = 1;
});
