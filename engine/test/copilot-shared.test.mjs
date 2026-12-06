// The shared pieces the Copilot provider relies on: neutralize sets aside the
// Copilot and other agents' config, reference copies never keep a config dir
// name, facts turns off model tools for copilot, workflow validation knows the
// provider, and rate limits are recognised in Copilot CLI's wording.
import './helpers/rp.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { neutralize } from '../neutralize.mjs';
import { referenceName } from '../lib/reference.mjs';
import { forProvider } from '../facts.mjs';
import { checkKitPin, checkWorkflow, providerOf } from '../lib/workflow-check.mjs';
import { failureReason } from '../lib/completion.mjs';
import { RP } from './helpers/rp.mjs';

const KIT = fileURLToPath(new URL('../../', import.meta.url));
let tmp;
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'copilot-shared-'));
});
after(() => rmSync(tmp, { recursive: true, force: true }));

const put = (root, files) => {
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), text);
  }
};

test('neutralize with provider copilot sets aside Copilot, Gemini and .agents config, but never .github/workflows; claude keeps them', () => {
  const root = join(tmp, 'n');
  put(root, {
    '.github/copilot-instructions.md': 'x',
    '.github/instructions/py.instructions.md': 'x',
    '.github/agents/a.agent.md': 'x',
    '.github/skills/s/SKILL.md': 'x',
    '.github/prompts/p.prompt.md': 'x',
    '.github/chatmodes/c.chatmode.md': 'x',
    '.github/hooks/h.json': 'x',
    '.github/copilot/settings.json': '{}',
    'tools/lsp.json': '{}',
    '.github/mcp.json': '{}',
    '.github/workflows/ci.yml': 'x',
    '.vscode/mcp.json': '{}',
    '.vscode/settings.json': '{}',
    'GEMINI.md': 'x',
    'pkg/.agents/skills/s/SKILL.md': 'x',
    'pkg/.copilot/x': 'x',
    '.gemini/settings.json': 'x',
    'docs/instructions/how.md': 'x',
  });
  const claude = join(tmp, 'n-claude');
  cpSync(root, claude, { recursive: true });
  neutralize(claude);
  for (const p of ['.github/copilot-instructions.md', '.github/agents/a.agent.md', 'GEMINI.md', '.github/mcp.json', 'pkg/.agents/skills/s/SKILL.md']) assert.ok(existsSync(join(claude, p)), `claude provider keeps ${p}`);
  neutralize(root, { copilot: true });
  const has = (p) => existsSync(join(root, p));
  for (const p of ['.github/copilot-instructions.md', '.github/instructions', '.github/agents', '.github/skills', '.github/prompts', '.github/chatmodes', '.github/hooks', '.github/copilot', 'tools/lsp.json', '.github/mcp.json', '.vscode/mcp.json', 'GEMINI.md', 'pkg/.agents', 'pkg/.copilot', '.gemini']) {
    assert.ok(!has(p), `${p} set aside`);
    assert.ok(has(`${p}.pr-head`), `${p}.pr-head`);
  }
  for (const p of ['.github/workflows/ci.yml', '.vscode/settings.json', 'docs/instructions/how.md']) assert.ok(has(p), `${p} kept`);
});

test('reference copies rename every agent config segment, so OUT (a Copilot --add-dir) holds no skills or agents dir', () => {
  assert.equal(referenceName('.github/copilot-instructions.md'), 'dot-github/copilot-instructions.md.ref');
  assert.equal(referenceName('app/.agents/skills/s/SKILL.md'), 'app/dot-agents/skills/s/SKILL.md.ref');
  assert.equal(referenceName('.claude/rules/x.md'), 'dot-claude/rules/x.md.ref');
  assert.equal(referenceName('a/.copilot/b/.gemini/c'), 'a/dot-copilot/b/dot-gemini/c.ref');
  assert.equal(referenceName('docs/github/x.md'), 'docs/github/x.md.ref');
});

test('facts: with provider copilot the opt-in model tools are off; claude keeps the config as is', () => {
  const on = { ...RP, config: { ...RP.config, model: { ...RP.config.model, ghRead: true, reply: true } } };
  assert.equal(forProvider(on, 'claude'), on);
  assert.equal(forProvider(on, undefined), on);
  const off = forProvider(on, 'copilot');
  assert.equal(off.config.model.ghRead, false);
  assert.equal(off.config.model.reply, false);
  assert.equal(on.config.model.ghRead, true, 'the original is not mutated');
});

test('rate limits are recognised in Copilot CLI wording, only in the log tail', () => {
  assert.equal(failureReason('test fixture line 429 failed'), 'failed', 'a bare 429 is not a rate limit');
  for (const line of ['Error: 429 Too Many Requests', 'HTTP 429 from the model endpoint', 'You have exceeded your monthly premium request allowance', 'quota exceeded for this model', 'premium requests exhausted']) assert.equal(failureReason(`...\n${line}\n`), 'rate-limited', line);
  assert.equal(failureReason('Execution failed: Model "x" is not available.'), 'failed');
  assert.equal(failureReason(`premium requests exhausted\n${'x'.repeat(5000)}`), 'failed');
});

const EXAMPLE = readFileSync(join(KIT, 'examples/consumer/.github/workflows/pr-review.yml'), 'utf8');
const SHA = 'a'.repeat(40);
const copilotWf = (edit = (s) => s) => edit(EXAMPLE.replaceAll('KIT_SHA', SHA).replace('claude_code_oauth_token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}', 'provider: copilot\n          copilot_token: ${{ secrets.COPILOT_TOKEN }}'));

test('providerOf reads a literal provider, defaults to claude, takes one expression as either, refuses the rest', () => {
  assert.equal(providerOf('- uses: x\n  with:\n    provider: copilot'), 'copilot');
  assert.equal(providerOf("- uses: x\n  with:\n    provider: 'claude'"), 'claude');
  assert.equal(providerOf('- uses: x\n  with:\n    foo: bar'), 'claude');
  assert.equal(providerOf("- uses: x\n  with:\n    provider: ${{ vars.P || 'claude' }}"), 'either');
  assert.equal(providerOf('- uses: x\n  with:\n    provider: copilot ${{ vars.P }}'), null);
  assert.equal(providerOf('- uses: x\n  with:\n    provider: gemini'), null);
});

test('workflow validation: copilot needs copilot_token or copilot-requests: write; claude needs its token; copilot_token maps only to review or learn', () => {
  const errs = (t) => checkWorkflow(t).errors.join('\n');
  assert.equal(errs(copilotWf()), '');
  assert.equal(checkWorkflow(copilotWf()).provider, 'copilot');
  const noToken = copilotWf((s) => s.replace(/\n\s+copilot_token: .*/, ''));
  assert.match(errs(noToken), /provider copilot needs copilot_token on the review step, or permissions copilot-requests: write/);
  assert.equal(errs(noToken.replace('      pull-requests: write', '      pull-requests: write\n      copilot-requests: write')), '');
  assert.match(errs(EXAMPLE.replaceAll('KIT_SHA', SHA).replace(/\n\s+claude_code_oauth_token: .*/, '')), /provider claude needs claude_code_oauth_token/);
  assert.match(errs(copilotWf((s) => s.replace('provider: copilot', 'provider: gemini'))), /provider must be claude, copilot or one/);
  const either = copilotWf((s) => s.replace('provider: copilot', "provider: ${{ vars.PR_REVIEW_PROVIDER || 'claude' }}"));
  assert.match(errs(either), /set by an expression needs claude_code_oauth_token/);
  assert.equal(errs(either.replace('copilot_token: ${{ secrets.COPILOT_TOKEN }}', 'copilot_token: ${{ secrets.COPILOT_TOKEN }}\n          claude_code_oauth_token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}')), '');
  assert.match(errs(copilotWf((s) => s.replace('id_key: ${{ secrets.PR_REVIEW_ID_KEY }}', 'id_key: ${{ secrets.PR_REVIEW_ID_KEY }}\n          copilot_token: ${{ secrets.COPILOT_TOKEN }}'))), /copilot_token may only be passed to the review or learn action/);
});

test('kit pin with provider copilot: the pinned commit must carry the Copilot sandbox and the CLI lockfile', () => {
  const kit = join(tmp, 'kit');
  mkdirSync(kit);
  const g = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: kit, encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'main');
  for (const p of ['actions', 'engine/copilot.mjs', 'engine/copilot-cli']) cpSync(join(KIT, p), join(kit, p), { recursive: true });
  g('add', '-A');
  g('commit', '-qm', 'kit');
  const good = g('rev-parse', 'HEAD');
  assert.deepEqual(checkKitPin(good, kit, { provider: 'copilot' }), []);
  writeFileSync(join(kit, 'engine/copilot.mjs'), readFileSync(join(kit, 'engine/copilot.mjs'), 'utf8').replace("'--no-custom-instructions',", '').replace("'--disable-builtin-mcps',", '').replace('`--available-tools=${MODEL_TOOLS.join', '`--tools=${MODEL_TOOLS.join'));
  writeFileSync(join(kit, 'actions/review/action.yml'), readFileSync(join(kit, 'actions/review/action.yml'), 'utf8').replace('- name: Review (Copilot)', '- name: Review via Copilot'));
  rmSync(join(kit, 'engine/copilot-cli/package-lock.json'));
  g('commit', '-qam', 'weak');
  const weak = g('rev-parse', 'HEAD');
  const errors = checkKitPin(weak, kit, { provider: 'copilot' }).join('\n');
  for (const re of [/--no-custom-instructions/, /--disable-builtin-mcps/, /--available-tools allowlist/, /no Copilot provider/, /pinned by a lockfile/]) assert.match(errors, re);
  assert.deepEqual(checkKitPin(weak, kit), [], 'claude consumers do not need the Copilot pieces');
  assert.match(checkKitPin(weak, kit, { provider: 'either' }).join('\n'), /--no-custom-instructions/, 'a variable-chosen provider needs both sandboxes');
});

test('the Copilot example workflows validate with no errors, and the review job has no id-token permission', () => {
  for (const [f, kind] of [['pr-review.yml', 'review'], ['pr-review-learn.yml', 'learn']]) {
    const text = readFileSync(join(KIT, 'examples/copilot/.github/workflows', f), 'utf8');
    const r = checkWorkflow(text.replaceAll('KIT_SHA', SHA), { kind });
    assert.deepEqual(r.errors, [], f);
    assert.equal(r.provider, 'copilot', f);
    assert.ok(!/id-token/.test(text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')), `${f}: no id-token`);
  }
});

test('kitOwner: a mirrored kit (GitHub Enterprise Server) validates under its own owner, and only that owner counts as the kit', () => {
  const mirrored = copilotWf().replaceAll('marcusk639/pr-review-kit', 'cgi-federal/pr-review-kit');
  assert.deepEqual(checkWorkflow(mirrored, { kitOwner: 'cgi-federal' }).errors, []);
  assert.match(checkWorkflow(mirrored).errors.join('\n'), /does not use pr-review-kit\/actions\/review/);
});

test('the GHES organization example validates under a mirrored kit owner, with every setting from organization variables and secrets', () => {
  for (const [f, kind] of [['pr-review.yml', 'review'], ['pr-review-learn.yml', 'learn']]) {
    const text = readFileSync(join(KIT, 'examples/copilot-ghes/.github/workflows', f), 'utf8');
    const r = checkWorkflow(text.replaceAll('KIT_SHA', SHA).replaceAll('KIT_OWNER', 'cgi-federal'), { kind, kitOwner: 'cgi-federal', securityChannel: 'private-repo-issue' });
    assert.deepEqual(r.errors, [], f);
    assert.match(text, /copilot_ghes: \$\{\{ vars\.PR_REVIEW_COPILOT_GHES \}\}/, f);
    assert.match(text, /runs-on: \$\{\{ vars\.PR_REVIEW_RUNNER \|\| 'ubuntu-latest' \}\}/, f);
  }
});

test('the dual-provider example: one workflow, the provider from a variable, both tokens, no errors', () => {
  const text = readFileSync(join(KIT, 'examples/dual/.github/workflows/pr-review.yml'), 'utf8').replaceAll('KIT_SHA', SHA);
  const r = checkWorkflow(text, { securityChannel: 'private-repo-issue' });
  assert.deepEqual(r.errors, []);
  assert.equal(r.provider, 'either');
  assert.match(text, /provider: \$\{\{ vars\.PR_REVIEW_PROVIDER \|\| 'claude' \}\}/);
});

test('GHES URLs: unset means github.com; set but unusable is an error, never a silent github.com fallback', async () => {
  const { apiBase, nextPath } = await import('../lib/gh.mjs');
  const { externalsBase } = await import('../externals.mjs');
  assert.equal(apiBase({}), 'https://api.github.com');
  assert.equal(apiBase({ GITHUB_API_URL: 'https://ghe.example/api/v3/' }), 'https://ghe.example/api/v3');
  for (const bad of ['http://ghe.example/api/v3', 'https://u@evil.example', 'ghe.example', 'https://ghe.example/api v3']) assert.throws(() => apiBase({ GITHUB_API_URL: bad }), bad);
  const saved = process.env.GITHUB_API_URL;
  process.env.GITHUB_API_URL = 'https://ghe.example/api/v3';
  try {
    assert.equal(nextPath('<https://ghe.example/api/v3/repos/a/b/pulls?page=2>; rel="next"'), '/repos/a/b/pulls?page=2');
    assert.equal(nextPath('<https://api.github.com/repos/a/b/pulls?page=2>; rel="next"'), null, 'never follow a link to another host');
    assert.equal(nextPath('<https://ghe.example.evil/api/v3/x>; rel="next"'), null);
  } finally {
    if (saved === undefined) delete process.env.GITHUB_API_URL;
    else process.env.GITHUB_API_URL = saved;
  }
  assert.equal(externalsBase({}), 'https://github.com/');
  assert.equal(externalsBase({ GITHUB_SERVER_URL: 'https://ghe.example' }), 'https://ghe.example/');
  assert.equal(externalsBase({ GITHUB_SERVER_URL: 'https://ghe.example:8443/' }), 'https://ghe.example:8443/');
  for (const bad of ['http://ghe.example', 'https://ghe.example/sub', 'https://u@ghe.example']) assert.throws(() => externalsBase({ GITHUB_SERVER_URL: bad }), bad);
});

test('kitOwner: an owner name or the default; anything a RegExp could misread is rejected', async () => {
  const { normalizeConfig, DEFAULTS } = await import('../lib/config.mjs');
  const base = JSON.parse(readFileSync(join(KIT, 'examples/consumer/.pr-review/config.json'), 'utf8'));
  assert.equal(normalizeConfig(base).config.kitOwner, DEFAULTS.kitOwner);
  assert.equal(normalizeConfig({ ...base, kitOwner: 'cgi-federal' }).config.kitOwner, 'cgi-federal');
  for (const bad of ['.*', 'a|b', '-x', 'x'.repeat(40), 'a/b', '']) {
    const r = normalizeConfig({ ...base, kitOwner: bad });
    assert.equal(r.config.kitOwner, DEFAULTS.kitOwner, bad);
    assert.ok(r.errors.some((e) => /kitOwner/.test(e)), bad);
  }
});

test('the workflow-edit state is a Claude-only signal', async () => {
  const { tracksWorkflowEdit } = await import('../facts.mjs');
  assert.equal(tracksWorkflowEdit('copilot'), false);
  assert.equal(tracksWorkflowEdit('claude'), true);
  assert.equal(tracksWorkflowEdit(undefined), true);
});

test('neutralize.mjs as a step reads the provider from PR_REVIEW_PROVIDER', () => {
  const root = join(tmp, 'n-cli');
  put(root, { '.github/agents/a.agent.md': 'x', 'GEMINI.md': 'x', 'CLAUDE.md': 'x' });
  const run = (env) => execFileSync(process.execPath, [join(KIT, 'engine/neutralize.mjs'), root], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
  run({});
  assert.ok(existsSync(join(root, 'CLAUDE.md.pr-head')) && existsSync(join(root, '.github/agents')), 'claude: only the shared set');
  run({ PR_REVIEW_PROVIDER: 'copilot' });
  assert.ok(existsSync(join(root, '.github/agents.pr-head')) && existsSync(join(root, 'GEMINI.md.pr-head')));
});

test('learning workflow on Copilot: copilot-requests: write is its one allowed write; a copilot learn step needs a token or that permission', async () => {
  const { validateLearnWorkflow } = await import('../learn/validate-learn.mjs');
  const root = join(tmp, 'learn-v');
  const learn = readFileSync(join(KIT, 'examples/copilot/.github/workflows/pr-review-learn.yml'), 'utf8').replaceAll('KIT_SHA', SHA);
  const review = copilotWf();
  const check = (text) => {
    put(root, { '.github/workflows/pr-review-learn.yml': text, '.github/workflows/pr-review.yml': review });
    const errors = [];
    validateLearnWorkflow(root, { config: { learnWorkflowPath: '.github/workflows/pr-review-learn.yml', workflowPath: '.github/workflows/pr-review.yml' } }, { errors });
    return errors.join('\n');
  };
  assert.equal(check(learn), '');
  const viaPermission = learn.replace(/\n\s+copilot_token: .*/, '').replace('      issues: read\n', '      issues: read\n      copilot-requests: write\n');
  assert.equal(check(viaPermission), '');
  assert.match(check(learn.replace(/\n\s+copilot_token: .*/, '')), /provider copilot needs copilot_token on the learn step/);
  assert.match(check(viaPermission.replace('copilot-requests: write', 'contents: write')), /must not have write permissions/);
  const claudeLearn = readFileSync(join(KIT, 'examples/consumer/.github/workflows/pr-review-learn.yml'), 'utf8').replaceAll('KIT_SHA', SHA);
  assert.match(check(claudeLearn.replace('      issues: read\n', '      issues: read\n      copilot-requests: write\n')), /must not have write permissions/, 'claude learn jobs get no copilot exemption');
});
