#!/usr/bin/env node
// The GitHub Copilot provider for the review and distill models (actions/review
// and actions/learn with provider: copilot), run as the runner user:
//   review    build the review tree from the neutralized workspace and the trust
//             checkout (PR_REVIEW_BASE), then run the review model
//   distill   build the tree from the default-branch checkout's .pr-review/, then
//             run the distill model
//
// Copilot CLI's path rules match exact paths, not globs, so the Claude deny lists
// cannot be carried over. The sandbox is a curated copy instead: the model's
// working directory is a read-only copy of the tracked files (no .git, no trust
// or publish checkout, no withheld path, PR instruction files only as *.pr-head
// data), OUT is the one added directory, and only the run's output files in OUT
// are writable. A non-interactive run denies every read outside those two roots
// and every write not allowed here. The shell, web, MCP, memory, skill and
// subagent tools are not available at all, custom instructions are not loaded,
// and the CLI starts with an empty COPILOT_HOME and a minimal environment (PATH,
// HOME, the Copilot token; copilotEnv): no runner or OIDC token. With a PAT the
// CLI holds no repository-write credential; with the workflow token (empty
// copilot_token) it holds github.token with the job's permissions.
//
// Writes the run's log to <work>/execution.log (the action's execution_file) and
// exits non-zero when the CLI fails or times out; the action step is
// continue-on-error, and publish reports the run as not completed.
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { git } from './lib/diff.mjs';
import { matches } from './lib/glob.mjs';
import { PROJECT_SUBDIR, loadProject } from './lib/config.mjs';
import { EXTERNAL_ROOT } from './externals.mjs';

// The only tools the model is told about. apply_patch is how some models
// (GPT) write; its writes need the same write permission as create and edit.
export const MODEL_TOOLS = ['view', 'glob', 'grep', 'create', 'edit', 'apply_patch'];
// Denied as well, in case a CLI version exposes one of them outside the list.
export const DENIED_KINDS = ['shell', 'url', 'memory'];
export const OUTPUT_FILES = { review: ['inline.json', 'findings.json', 'summary.md'], distill: ['proposals.json'] };
export const DEFAULT_MODEL = 'claude-opus-5.5';
const DEFAULT_TIMEOUT_MINUTES = 20;
const UNAVAILABLE_MODEL_RE = /Model "[^"\n]{1,80}" is not available/;

// Never copied: the reviewer project (the trust copy is added separately), the
// action's checkouts and snapshots, and Serena's state.
const ALWAYS_EXCLUDED = [new RegExp(`^${PROJECT_SUBDIR.replace('.', '\\.')}/`), /^\.review-(base|publish)\//, /^\.pr-review-external\//, /^\.claude-pr\//, /(^|\/)\.serena\//];

// Tool rules and directories are passed as single arguments; a path must still
// be one plain absolute path so no rule can smuggle in another.
const PLAIN_PATH = /^\/[A-Za-z0-9_./-]+$/;
const safeRel = (p) => typeof p === 'string' && p !== '' && !p.startsWith('/') && !p.split('/').some((s) => s === '' || s === '.' || s === '..');

// Tracked paths the model may read: everything but the always-excluded paths
// and config.withheld (the model must never see a withheld file).
export function treeList(paths, config) {
  return paths.filter((p) => safeRel(p) && !ALWAYS_EXCLUDED.some((re) => re.test(p)) && !config.withheld.some((g) => matches(p, g)));
}

// The trust checkout's .pr-review/ files, minus Serena state and withheld paths.
export function projectList(paths, config) {
  const prefix = `${PROJECT_SUBDIR}/`;
  return paths.filter((p) => safeRel(p) && p.startsWith(prefix) && !/(^|\/)\.serena\//.test(p) && !config.withheld.some((g) => matches(p, g)));
}

// Where neutralize left a tracked path: any segment it set aside is
// <segment>.pr-head on disk. null when neither form exists.
export function onDisk(root, path, exists = existsSync) {
  let cur = '';
  for (const seg of path.split('/')) {
    const plain = cur ? `${cur}/${seg}` : seg;
    if (exists(join(root, plain))) cur = plain;
    else if (exists(join(root, `${plain}.pr-head`))) cur = `${plain}.pr-head`;
    else return null;
  }
  return cur;
}

// Copies one regular file read-only; symlinks, directories and anything else
// are skipped (neutralize already replaced the PR's symlinks).
function copyRegular(src, dest) {
  let st;
  try {
    st = lstatSync(src);
  } catch {
    return false;
  }
  if (!st.isFile()) return false;
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
  chmodSync(dest, 0o444);
  return true;
}

// Every regular file under dir, as paths relative to root (no symlink is followed).
function walkFiles(root, dir) {
  const out = [];
  let names;
  try {
    names = readdirSync(join(root, dir));
  } catch (err) {
    // Absent is empty; any other failure stops the run rather than drop files quietly.
    if (err?.code === 'ENOENT') return out;
    throw err;
  }
  for (const name of names) {
    const rel = `${dir}/${name}`;
    const st = lstatSync(join(root, rel));
    if (st.isDirectory()) out.push(...walkFiles(root, rel));
    else if (st.isFile()) out.push(rel);
  }
  return out;
}

// The trust checkout's tracked .pr-review/ paths; the local CLI's base is a
// plain copy of .pr-review/ (no .git), so its regular files are listed instead.
function projectPaths(base) {
  return existsSync(join(base, '.git')) ? git(['ls-files', '-z', '--', PROJECT_SUBDIR], base).split('\0') : walkFiles(base, PROJECT_SUBDIR);
}

const freshDir = (dir) => {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
};

// The review model's working directory: the PR head's tracked files as
// neutralize left them, the trust copy of .pr-review/, and the external
// counterpart copies, minus withheld paths. Returns counts for the log.
export function buildReviewTree({ workspace, base, dest, config }) {
  freshDir(dest);
  const counts = { files: 0, missing: 0, project: 0, external: 0 };
  for (const p of treeList(git(['ls-files', '-z'], workspace).split('\0'), config)) {
    const rel = onDisk(workspace, p);
    if (rel && copyRegular(join(workspace, rel), join(dest, rel))) counts.files++;
    else counts.missing++;
  }
  for (const p of projectList(projectPaths(base), config)) if (copyRegular(join(base, p), join(dest, p))) counts.project++;
  // Withheld globs are matched against the external path and against the path
  // inside its repository (.pr-review-external/<dir>/<path>), whichever hits.
  const inner = (p) => p.split('/').slice(2).join('/');
  for (const p of walkFiles(workspace, EXTERNAL_ROOT)) if (!config.withheld.some((g) => matches(p, g) || matches(inner(p), g)) && copyRegular(join(workspace, p), join(dest, p))) counts.external++;
  return counts;
}

// The distill model's working directory: the default branch's .pr-review/.
export function buildDistillTree({ workspace, dest, config }) {
  freshDir(dest);
  const counts = { project: 0 };
  for (const p of projectList(git(['ls-files', '-z', '--', PROJECT_SUBDIR], workspace).split('\0'), config)) if (copyRegular(join(workspace, p), join(dest, p))) counts.project++;
  return counts;
}

export function copilotArgs({ prompt, model, effort, out, writable, logDir }) {
  if (!PLAIN_PATH.test(out) || !PLAIN_PATH.test(logDir)) throw new Error('OUT and the log directory must be plain absolute paths');
  const args = [
    '-p',
    prompt,
    '--silent',
    '--no-ask-user',
    '--no-custom-instructions',
    '--disable-builtin-mcps',
    '--disallow-temp-dir',
    '--no-bash-env',
    '--no-experimental',
    '--no-auto-update',
    '--disable-mcp-server=computer-use',
    '--stream=off',
    ...(model ? [`--model=${model}`] : []),
    `--available-tools=${MODEL_TOOLS.join(',')}`,
    `--deny-tool=${DENIED_KINDS.join(',')}`,
    `--add-dir=${out}`,
    `--log-dir=${logDir}`,
  ];
  for (const f of writable) args.push(`--allow-tool=write(${join(out, f)})`);
  if (effort) args.push(`--effort=${effort}`);
  return args;
}

export const GHES_HOST = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(?::\d{1,5})?$/;

// The CLI's whole environment. s2s: the token is the workflow's own
// github.token (permissions copilot-requests: write), which the CLI accepts
// only with S2STOKENS set. ghesHost: the GitHub Enterprise Server instance's
// own Copilot provider (GHES 3.22.3+, configured by its admin with ghe-config
// app.copilot-proxy.*): offline mode, the token is a token for that instance,
// and nothing reaches GitHub's cloud.
export function copilotEnv({ token, s2s = false, ghesHost = '', home, nodeDir = dirname(process.execPath) }) {
  const env = { PATH: `${nodeDir}:/usr/local/bin:/usr/bin:/bin`, HOME: home, COPILOT_HOME: join(home, '.copilot'), COPILOT_AUTO_UPDATE: 'false', NO_COLOR: '1', LANG: 'C.UTF-8' };
  if (ghesHost) {
    if (!GHES_HOST.test(ghesHost)) throw new Error('COPILOT_GHES_HOST must be a host name');
    Object.assign(env, { COPILOT_PROVIDER_GHES_HOST: ghesHost, COPILOT_PROVIDER_GHES_TOKEN: token, COPILOT_OFFLINE: 'true' });
  } else {
    env.COPILOT_GITHUB_TOKEN = token;
    if (s2s) env.S2STOKENS = 'true';
  }
  return env;
}

function runCli({ bin, args, env, cwd, timeoutMs, log }) {
  const r = spawnSync(bin, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 });
  appendFileSync(log, `${r.stdout ?? ''}${r.stderr ?? ''}`);
  if (r.error?.code === 'ETIMEDOUT') appendFileSync(log, `\npr-review: copilot timed out after ${Math.round(timeoutMs / 60000)} minute(s)\n`);
  else if (r.error?.code === 'ENOENT') appendFileSync(log, `\npr-review: Copilot CLI not found at ${bin} (see the Install Copilot CLI step)\n`);
  else if (r.error) appendFileSync(log, `\npr-review: copilot did not start (${r.error.code ?? 'error'})\n`);
  // Only the CLI's own stderr decides a retry: stdout carries model text.
  return { ok: !r.error && r.status === 0, status: r.status, stderr: r.stderr ?? '' };
}

// Copilot CLI ignores a classic PAT and then reports "No authentication information found"
// (docs.github.com: Troubleshooting GitHub Copilot CLI authentication). Never echoes the token.
export function tokenProblem(token) {
  return /^ghp_/.test(token ?? '')
    ? 'copilot_token is a classic personal access token (ghp_), which Copilot CLI does not accept: use a fine-grained personal access token owned by a personal account, with only the "Copilot Requests" permission'
    : null;
}

const AUTH_FAILURE_RE = /No authentication information found|Authentication failed|Classic Personal Access Tokens/;
const STDERR_LINES = 20;

// The CLI's stderr for the step log. Every line is prefixed, so no line can act as a
// workflow command (::add-mask::, ::error:: ...); the token is masked; at most STDERR_LINES.
export function stderrReport(stderr, token) {
  const lines = (stderr ?? '').split('\n').filter((l) => l.trim() !== '');
  const mask = (l) => (token ? l.split(token).join('***') : l);
  const shown = lines.slice(0, STDERR_LINES).map((l) => `copilot stderr: ${mask(l)}`);
  if (lines.length > STDERR_LINES) shown.push(`copilot stderr: (${lines.length - STDERR_LINES} more line(s) in the execution log)`);
  return shown.join('\n');
}

function main() {
  const mode = process.argv[2];
  if (!(mode in OUTPUT_FILES)) throw new Error('usage: copilot.mjs review | distill');
  const env = process.env;
  // Real paths: the CLI resolves symlinks before matching a write rule.
  let out = resolve(env.OUT ?? '');
  try {
    out = realpathSync(out);
  } catch {
    // facts creates OUT; a missing one fails below or in the CLI
  }
  const work = resolve(env.COPILOT_WORK || join(env.RUNNER_TEMP || '/tmp', `pr-review-copilot-${mode}`));
  if (!env.OUT || !PLAIN_PATH.test(out) || !PLAIN_PATH.test(work)) throw new Error('OUT and COPILOT_WORK must be plain absolute paths');
  if (!env.COPILOT_TOKEN) throw new Error('no Copilot token (pass copilot_token; on github.com an empty one with copilot-requests: write uses the workflow token)');
  if (!env.PR_REVIEW_PROMPT) throw new Error('no prompt');
  const workspace = resolve('.');
  const tree = join(work, 'tree');
  const home = join(work, 'home');
  const logDir = join(work, 'logs');
  const log = join(work, 'execution.log');
  freshDir(home);
  mkdirSync(logDir, { recursive: true });
  writeFileSync(log, '');
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `execution_file=${log}\n`);

  let counts;
  if (mode === 'review') {
    const base = resolve(env.PR_REVIEW_BASE || '.review-base');
    const project = loadProject(join(base, PROJECT_SUBDIR));
    if (project.errors.length) throw new Error('project config invalid');
    counts = buildReviewTree({ workspace, base, dest: tree, config: project.config });
  } else {
    const project = loadProject(join(workspace, PROJECT_SUBDIR));
    if (project.errors.length) throw new Error('project config invalid');
    counts = buildDistillTree({ workspace, dest: tree, config: project.config });
  }
  process.stdout.write(`copilot: tree ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' ')}\n`);
  if (counts.project === 0) process.stdout.write('::warning::pr-review copilot: the tree holds no .pr-review/ knowledge files\n');

  const minutes = Number(env.COPILOT_TIMEOUT_MINUTES) > 0 ? Number(env.COPILOT_TIMEOUT_MINUTES) : DEFAULT_TIMEOUT_MINUTES;
  process.stdout.write(`copilot: time limit ${minutes} minute(s)\n`);
  const bin = env.COPILOT_BIN || 'copilot';
  // copilot_ghes: on (the action) takes the instance from the runner's
  // GITHUB_SERVER_URL; COPILOT_GHES_HOST is for local runs only, so no job
  // environment can change where the token goes.
  let ghesHost = env.GITHUB_ACTIONS === 'true' ? '' : env.COPILOT_GHES_HOST || '';
  if (env.COPILOT_GHES === 'on') {
    const host = /^https:\/\/([^/]+)\/?$/.exec(env.GITHUB_SERVER_URL ?? '')?.[1] ?? '';
    if (!host || host === 'github.com') throw new Error('copilot_ghes is on, but this run is not on a GitHub Enterprise Server instance (GITHUB_SERVER_URL)');
    ghesHost = host;
  }
  // On an Enterprise Server instance with copilot_ghes off, the workflow token
  // belongs to the instance: never send it to github.com's Copilot. (GHE.com,
  // data residency, is GitHub's cloud: its workflow token is a Copilot token.)
  const server = /^https:\/\/([^/]+)\/?$/.exec(env.GITHUB_SERVER_URL ?? '')?.[1];
  if (!ghesHost && env.COPILOT_S2S === 'true' && server && server !== 'github.com' && !server.endsWith('.ghe.com')) throw new Error('on GitHub Enterprise Server, set copilot_ghes: on, or pass a github.com copilot_token');
  const problem = ghesHost ? null : tokenProblem(env.COPILOT_TOKEN);
  if (problem) throw new Error(problem);
  const cliEnv = copilotEnv({ token: env.COPILOT_TOKEN, s2s: env.COPILOT_S2S === 'true', ghesHost, home });
  const run = (model, prompt = env.PR_REVIEW_PROMPT) => runCli({ bin, args: copilotArgs({ prompt, model, effort: env.COPILOT_EFFORT || '', out, writable: OUTPUT_FILES[mode], logDir }), env: cliEnv, cwd: tree, timeoutMs: minutes * 60000, log });
  // On a GHES instance's provider the admin chose the model: pass one only when
  // the workflow names it, and there is no cloud "auto" to fall back to.
  const model = env.COPILOT_MODEL || (ghesHost ? '' : DEFAULT_MODEL);
  if (ghesHost) process.stdout.write(`copilot: GitHub Enterprise Server provider on ${ghesHost} (offline)\n`);
  let r = run(model);
  // A plan or an Actions token may not offer the configured model: review with
  // Copilot's own choice rather than not at all, and say so.
  if (!r.ok && !ghesHost && model !== 'auto' && UNAVAILABLE_MODEL_RE.test(r.stderr)) {
    process.stdout.write(`::warning::pr-review: Copilot model ${model} is not available to this token; retrying with auto\n`);
    appendFileSync(log, `\npr-review: model ${model} not available; retrying with auto\n`);
    // Nothing the first attempt wrote may pass for the retry's output.
    for (const f of OUTPUT_FILES[mode]) rmSync(join(out, f), { force: true });
    const note = mode === 'review' ? `\nThe configured model (${model}) was not available, so Copilot chose one: say "reviewed with Copilot auto; ${model} unavailable" under ## Not reviewed / limits.` : '';
    r = run('auto', `${env.PR_REVIEW_PROMPT}${note}`);
  }
  if (!r.ok) {
    process.exitCode = 1;
    // Publish only says the review did not complete: the reason belongs in this step's log.
    const report = stderrReport(r.stderr, env.COPILOT_TOKEN);
    process.stdout.write(`::error::pr-review copilot: the Copilot CLI failed (${r.status === null ? 'no exit code' : `exit ${r.status}`}); its error follows\n${report ? `${report}\n` : ''}`);
    if (!ghesHost && AUTH_FAILURE_RE.test(r.stderr)) {
      process.stdout.write('::error::pr-review copilot: authentication failed: copilot_token must be a fine-grained personal access token owned by a personal account (not an organization) with only the "Copilot Requests" permission, or empty with copilot-requests: write on an organization repository\n');
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    process.stdout.write(`::error::pr-review copilot: ${err?.message ?? 'error'}\n`);
    process.exitCode = 1;
  }
}
