// Facts step: runs from the kit's pinned action path, against the PR-head
// working tree, with the project (config, routing, project checks, learned
// precision) read from the base checkout at PR_REVIEW_BASE. Writes the model's
// material into OUT and a read-only trusted snapshot to STATE_FILE. Never
// fails the job: a broken pre-check is "unavailable", a missing or invalid
// project config means tier "none" (no review).
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { git } from './lib/diff.mjs';
import { readPrDiff } from './lib/hunks.mjs';
import { route } from './lib/routing.mjs';
import { redact, redactTerms } from './lib/redact.mjs';
import { ghRequest, listIssueComments, listReactions, listReviewComments } from './lib/gh.mjs';
import { loadState } from './lib/state.mjs';
import { classify, maxTurnsFor } from './lib/tier.mjs';
import { computeIncrement } from './lib/increment.mjs';
import { writeMaterial } from './lib/material.mjs';
import { SUMMARY_MARKER } from './lib/markers.mjs';
import { runPaths } from './lib/paths.mjs';
import { PROJECT_SUBDIR, activeProject, setActiveProject } from './lib/config.mjs';
import { loadReviewProject } from './lib/project.mjs';
import { resolveProjectChecks, runProjectChecks } from './lib/project-checks.mjs';
import { readAt } from './lib/git-read.mjs';
import { hidePath, setKnownPaths, withheldDenies } from './lib/withheld.mjs';
import { mergeFromBase, writeCollaborators } from './lib/repo-facts.mjs';
import { verifyLearningPr } from './lib/learning-pr.mjs';
import { isEdited } from './lib/feedback.mjs';
import { buildFacts } from './lib/facts-render.mjs';
import { writeReference } from './lib/reference.mjs';
import { checkSecrets, checkPiiLogs, checkNewFileSize, checkTitleScope, checkSelfEdit, checkEnginePin, runVerifyDiff } from './hygiene.mjs';

export { buildFacts };

const MAX_COMMENT = 2000;
const MAX_CHANGED = 3000;
const ENGINE_DIR = dirname(fileURLToPath(import.meta.url));

// Only maintainers' words reach the model (config.trust.contextAssociations):
// in a public repo any other commenter could otherwise plant instructions.
const trusted = (x) => activeProject().config.trust.contextAssociations.includes(x?.author_association);

export async function gatherContext(repo, pr, pull, list = listIssueComments) {
  try {
    const body = trusted(pull)
      ? `PR description:\n${redact(String(pull?.body ?? ''))}`
      : 'PR description withheld: the PR author is not a repository maintainer.';
    // Edited comments no longer say what they said when the author was trusted.
    const comments = (await list(repo, pr)).filter((c) => trusted(c) && !isEdited(c) && !String(c.body ?? '').startsWith(SUMMARY_MARKER));
    const parts = [body];
    for (const c of comments) parts.push(`Comment:\n${redact(String(c.body ?? '')).slice(0, MAX_COMMENT)}`);
    return parts.join('\n\n');
  } catch {
    return 'PR context unavailable';
  }
}

const readOr = (p) => {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return null;
  }
};

async function runChecks({ files, repoRoot, baseSha, headSha, title, baseDir, projectChecks, learningPrApi }) {
  const config = activeProject().config;
  const verify = config.checks.verifyDiff ? join(baseDir, config.checks.verifyDiff.script) : null;
  const checks = [
    ['checkSecrets', () => checkSecrets(files)],
    ['checkPiiLogs', () => checkPiiLogs(files)],
    ['checkNewFileSize', () => checkNewFileSize(files, repoRoot)],
    ['checkTitleScope', () => checkTitleScope(title)],
    ['checkSelfEdit', () => checkSelfEdit(files, { baseSha, headSha, repoRoot, learningPrApi })],
    ['checkEnginePin', () => checkEnginePin({ base: readOr(join(baseDir, config.workflowPath)), head: readAt(headSha, config.workflowPath, repoRoot) })],
    ['runVerifyDiff', () => runVerifyDiff(baseSha, repoRoot, verify, headSha)],
  ];
  const builtin = checks.map(([check, fn]) => {
    try {
      return { check, facts: fn() };
    } catch (error) {
      return { check, error };
    }
  });
  let mergeBase = baseSha;
  try {
    mergeBase = git(['merge-base', baseSha, headSha], repoRoot).trim();
  } catch {
    // keep the base
  }
  return [...builtin, ...(await runProjectChecks(projectChecks, { files, repoRoot, baseSha, headSha, mergeBase, title, config }))];
}

// claude-code-action runs the model only when the PR's copy of the workflow
// is identical to the default branch's (its own workflow validation), so a PR
// that edits the review workflow, or adds it, is not reviewed. Publish uses
// this to say so instead of reporting a failed review. Claude provider only:
// the Copilot provider has no such check.
export const workflowEdited = (base, head) => base == null || head == null || base !== head;
export const tracksWorkflowEdit = (provider) => provider !== 'copilot';

let tierWritten = false;
const NO_TOOLS = { shell: 'off', allow: '' };
// The review step runs only when this wrote a tier other than none. extra_deny
// carries the model's Read denies for config.withheld paths; model_shell and
// extra_allow the opt-in tools (modelTools). The action denies Bash unless
// model_shell is exactly "on", so an unwritten output fails closed.
function tierOutput(tier, maxTurns, extraDeny = '', tools = NO_TOOLS) {
  tierWritten = true;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `tier=${tier}\nmax_turns=${maxTurns}\nextra_deny=${extraDeny ? `,${extraDeny}` : ''}\nmodel_shell=${tools.shell}\nextra_allow=${tools.allow}\n`);
}

// Tool rules must be one plain path: no comma, parenthesis, space or quote
// could then add a rule of its own.
const PLAIN_PATH = /^\/[A-Za-z0-9_./-]+$/;

// config.model's opt-in tools as allow rules (each followed by a comma, as the
// action prepends them): the exact gh read commands, and the reply command plus
// a write rule for OUT/reply.md. engineDir and out are absolute paths.
export function modelTools(config, { engineDir = ENGINE_DIR, out } = {}) {
  const { ghRead, reply } = config.model;
  if (!ghRead && !reply) return NO_TOOLS;
  if (!PLAIN_PATH.test(engineDir) || !PLAIN_PATH.test(String(out ?? ''))) {
    process.stdout.write('facts: model tools disabled (engine or OUT path is not plain)\n');
    return NO_TOOLS;
  }
  const allow = [];
  if (ghRead) allow.push('Bash(gh pr diff:*)', 'Bash(gh pr view:*)');
  if (reply) allow.push(`Bash(node ${engineDir}/reply.mjs)`, `Write(/${out}/reply.md)`, `Edit(/${out}/reply.md)`);
  return { shell: 'on', allow: allow.map((t) => `${t},`).join('') };
}

const UNAVAILABLE_RE = /(^|\s)unavailable(:|$)/;

// Checks that did not run: they threw, or reported themselves unavailable.
export function unavailableChecks(results) {
  return results.filter((r) => r.error || (r.facts ?? []).some((f) => UNAVAILABLE_RE.test(String(f.note ?? '')))).map((r) => r.check);
}

// The snapshot (STATE_FILE) is a copy outside the model's --add-dir: publish
// trusts only this one, since the model can Write OUT/state.json.
function writeOutputs({ out, stateFile }, text, state) {
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'facts.md'), redact(text));
  // The model's copy shows withheld paths only as hashes, and leaves out hunk
  // ranges (keyed by path, and publish's alone); the trusted snapshot keeps both.
  const { hunkRanges: _h, ...forModel } = state;
  writeFileSync(join(out, 'state.json'), redactTerms(JSON.stringify({ ...forModel, changedFiles: (state.changedFiles ?? []).map((p) => hidePath(p)) }, null, 2)));
  // The kit's generic procedure, from the pinned engine (the model reads it from OUT).
  copyFileSync(join(ENGINE_DIR, 'REVIEW.md'), join(out, 'REVIEW.md'));
  try {
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, JSON.stringify(state));
    // Read-only from here on; the workflow's cleanup restores write before rm.
    chmodSync(stateFile, 0o444);
    chmodSync(dirname(stateFile), 0o555);
  } catch {
    process.stdout.write('facts: state snapshot unavailable\n');
  }
  // A tier whose turn cap is 0 does not run the model.
  tierOutput(state.maxTurns > 0 ? state.tier : 'none', state.maxTurns, withheldDenies(process.cwd()), modelTools(activeProject().config, { out: resolve(out) }));
}

// This run's routed link types (the files it considered) ride in both
// OUT/state.json and the snapshot; publish adds them to linkTypesSeen on success.
export function recordRun(state, tier, routeResult, results = []) {
  return Object.assign(state, { tier, maxTurns: maxTurnsFor(tier), runLinkTypes: [...(routeResult?.linkTypes ?? [])], unavailableChecks: unavailableChecks(results) });
}

function recordMaterial(state, m) {
  state.prDiffAvailable = m.prDiff;
  state.prDiffTruncated = m.prDiffTruncated;
}

// PR_REVIEW_OFFLINE (local runs and tests): no GitHub calls, prior state empty.
function githubDeps(env) {
  if (env.PR_REVIEW_OFFLINE) return { offline: true, listIssueComments: async () => [], listReviewComments: async () => [], listReactions: async () => [], pull: async () => null };
  return { listIssueComments, listReviewComments, listReactions, request: ghRequest, pull: (repo, pr) => ghRequest('GET', `/repos/${repo}/pulls/${pr}`) };
}

// The project from the base checkout, or null (then: tier none, no review).
// The Copilot provider gives the model no shell (its permission rules cannot
// limit a shell to the exact gh and reply commands), so config.model's opt-in
// tools are off there; facts.md's Shell line says why (modelToolsWithheld).
export function forProvider(project, provider) {
  if (provider !== 'copilot') return project;
  const { model } = project.config;
  if (model.ghRead || model.reply) process.stdout.write('facts: config.model tools (gh read, reply) are not available with the copilot provider\n');
  return { ...project, modelToolsWithheld: Boolean(model.ghRead || model.reply), config: { ...project.config, model: { ...model, ghRead: false, reply: false } } };
}

export async function prepareProject(baseDir) {
  const dir = join(baseDir, PROJECT_SUBDIR);
  if (!existsSync(join(dir, 'config.json'))) return { project: null, why: 'no .pr-review/config.json on the base branch yet' };
  const project = loadReviewProject(dir);
  if (project.errors.length) return { project: null, why: `invalid project config: ${project.errors.slice(0, 5).join('; ')}` };
  const resolved = resolveProjectChecks(dir, project.config.checks.project);
  project.projectChecks = resolved.paths;
  project.loadErrors = resolved.errors;
  return { project };
}

async function main() {
  const env = process.env;
  const { REPO, PR, BASE_SHA, HEAD_SHA, PR_TITLE } = env;
  const run = runPaths();
  if (!run) {
    // Fail closed: no material, no snapshot, and the review step is skipped.
    process.stdout.write('facts failed: OUT or STATE_FILE unset\n');
    return tierOutput('none', 0);
  }
  const baseDir = resolve(env.PR_REVIEW_BASE || '.review-base');
  const prepared = await prepareProject(baseDir);
  if (!prepared.project) {
    process.stdout.write(`pr-review: ${redact(prepared.why)}; review skipped\n`);
    return tierOutput('none', 0);
  }
  const project = forProvider(prepared.project, env.PR_REVIEW_PROVIDER);
  setActiveProject(project);
  const deps = githubDeps(env);
  const { out } = run;
  const state = {
    lastReviewedSha: null,
    lastBaseSha: null,
    ledger: [],
    linkTypesSeen: [],
    runLinkTypes: [],
    inlineSlugs: [],
    // The PR's changed paths: publish posts inline comments only on these.
    changedFiles: [],
    // RIGHT-side hunk ranges per changed file: publish posts a suggestion only inside one.
    hunkRanges: {},
    tier: 'full',
    maxTurns: maxTurnsFor('full'),
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    pr: Number(PR),
    visibility: project.config.visibility,
    securityChannel: project.config.securityChannel,
    // The inline guard's fallback run start when the workflow's is missing.
    runStartedAt: new Date().toISOString(),
    // Whether OUT/pr.diff holds the real, whole diff; otherwise the review is labelled partial.
    prDiffAvailable: false,
    prDiffTruncated: false,
  };
  const loadFailures = (project.loadErrors ?? []).map((e) => ({ check: 'projectChecks', error: new Error(e) }));
  try {
    Object.assign(state, await loadState(REPO, PR, deps));
    const repoRoot = process.cwd();
    const { files: prFiles, hunkRanges } = readPrDiff(BASE_SHA, HEAD_SHA, repoRoot);
    state.hunkRanges = hunkRanges;
    if (tracksWorkflowEdit(env.PR_REVIEW_PROVIDER)) state.workflowEdited = workflowEdited(readOr(join(baseDir, project.config.workflowPath)), readAt(HEAD_SHA, project.config.workflowPath, repoRoot));
    const paths = [...new Set(prFiles.flatMap((f) => [f.oldFile, f.file]).filter(Boolean))];
    state.changedFiles = paths.slice(0, MAX_CHANGED);
    setKnownPaths(paths);
    const inc = computeIncrement({ ...state, baseSha: BASE_SHA, headSha: HEAD_SHA, prPaths: paths, cwd: repoRoot });
    const tier = classify({ ...state, ...inc, prFileCount: paths.length });
    const files = tier === 'full' ? prFiles : inc.incrementDiff;
    const factPaths = [...new Set(files.flatMap((f) => [f.oldFile, f.file]).filter(Boolean))];
    // Every GitHub read first; then the token leaves this process before any
    // check runs (project checks also run in a token-free child).
    const repoChecks = tier === 'none' ? [] : [{ check: 'mergeFromBase', facts: mergeFromBase(BASE_SHA, HEAD_SHA, repoRoot) }];
    if (!deps.offline) {
      const wc = await writeCollaborators(REPO, deps.request);
      state.writeCollaborators = wc.status;
      if (wc.facts.length) repoChecks.push({ check: 'writeCollaborators', facts: wc.facts });
    }
    let pull = null;
    try {
      pull = await deps.pull(REPO, PR);
    } catch {
      pull = null;
    }
    const prContext = pull ? await gatherContext(REPO, PR, pull, deps.listIssueComments) : 'PR context unavailable';
    // A learning PR is identified through the API (author, branch, commit logins), never git metadata.
    const learningPrApi = !deps.offline && paths.some((p) => p.startsWith(`${PROJECT_SUBDIR}/`)) ? await verifyLearningPr({ repo: REPO, pr: PR, branch: project.config.learning.branch, request: deps.request }) : false;
    delete process.env.GH_TOKEN;
    const checked = tier === 'none' ? [] : await runChecks({ files, repoRoot, baseSha: BASE_SHA, headSha: HEAD_SHA, title: PR_TITLE, baseDir, projectChecks: project.projectChecks, learningPrApi });
    const results = [...checked, ...repoChecks, ...(tier === 'none' ? [] : loadFailures)];
    mkdirSync(out, { recursive: true });
    if (tier !== 'none') recordMaterial(state, writeMaterial(out, { baseSha: BASE_SHA, headSha: HEAD_SHA, tier, incrementText: inc.incrementText, cwd: repoRoot }));
    const reference = tier === 'none' ? null : writeReference(out, BASE_SHA, repoRoot, project);
    const routeResult = route(factPaths);
    recordRun(state, tier, routeResult, results);
    const text = buildFacts({ files, routeResult, results, prContext, title: PR_TITLE, tier, driftFiles: inc.driftFiles, project, feedback: state.feedback, reference });
    writeOutputs(run, text, state);
  } catch (err) {
    process.stdout.write(`facts failed: ${err?.name ?? 'Error'}\n`);
    const empty = { packages: [], linkTypes: [], classes: [] };
    recordRun(state, 'full', empty, [{ check: 'facts', error: err }]);
    try {
      mkdirSync(out, { recursive: true });
      recordMaterial(state, writeMaterial(out, { baseSha: BASE_SHA, headSha: HEAD_SHA, tier: 'full', cwd: process.cwd() }));
    } catch {
      // the model reports the missing material
    }
    writeOutputs(run, buildFacts({ routeResult: empty, results: [{ check: 'facts', error: err }], prContext: 'PR context unavailable', title: PR_TITLE, tier: 'full', project }), state);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main()
    .catch(() => process.stdout.write('facts failed: Error\n'))
    .finally(() => {
      // Fail closed: any path that did not decide a tier skips the model.
      if (!tierWritten) tierOutput('none', 0);
      process.exitCode = 0;
    });
}
