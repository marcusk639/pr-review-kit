// Text checks on a consumer's review (or learning) workflow and on the kit
// commit it pins. No YAML parser (Node built-ins only), so comment lines are
// dropped first and every rule is written against GitHub's accepted forms.
import { execFileSync } from 'node:child_process';

const SHA_RE = /^[0-9a-f]{40}$/;
// Which kit action input each secret role may be mapped to.
const ROLES = {
  claude_code_oauth_token: { actions: ['review', 'learn'], what: 'the review or learn action' },
  copilot_token: { actions: ['review', 'learn'], what: 'the review or learn action' },
  id_key: { actions: ['publish'], what: 'the publish action' },
  advisory_token: { actions: ['publish'], what: 'the publish action' },
  private_issue_token: { actions: ['publish'], what: 'the publish action' },
  redact_terms: { actions: ['review', 'publish', 'learn'], what: 'the review, publish or learn action' },
};

export const stripComments = (yml) => String(yml ?? '').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

// Every step chunk, from every steps: block (any indentation).
export function stepsOf(yml) {
  const lines = yml.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*steps:\s*$/.test(lines[i])) continue;
    const base = lines[i].search(/\S/);
    const first = lines.slice(i + 1).find((l) => /^\s*- /.test(l));
    const indent = first ? first.search(/-/) : -1;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (l.trim() && l.search(/\S/) <= base) break;
      if (l.search(/\S/) === indent && l.trimStart().startsWith('- ')) out.push(l);
      else if (out.length && l.trim()) out[out.length - 1] += `\n${l}`;
    }
  }
  return out;
}

// Only the canonical kit, as the step's own uses: key.
// The default owner; a mirror (GitHub Enterprise Server) sets config.kitOwner.
export const KIT_OWNER = 'marcusk639';
export const kitAction = (step, owner = KIT_OWNER) => new RegExp(`^\\s*(?:- )?uses:\\s*['"]?${owner}/pr-review-kit/actions/([\\w-]+)@`, 'm').exec(step)?.[1] ?? null;

function checkUses(text, errors) {
  for (const m of text.matchAll(/uses:\s*['"]?([^\s'"]+)/g)) {
    const ref = m[1];
    if (ref.startsWith('./') || ref.startsWith('../')) errors.push(`${ref} is a local action; pin a repository action by SHA`);
    else if (ref.startsWith('docker://')) errors.push(`${ref}: docker actions are not allowed here`);
    else if (!SHA_RE.test(ref.split('@')[1] ?? '')) errors.push(`${ref} is not pinned to a full commit SHA`);
  }
  const pins = [...text.matchAll(/pr-review-kit\/actions\/[\w-]+@([0-9a-f]{40})/g)].map((m) => m[1]);
  if (new Set(pins).size > 1) errors.push('every pr-review-kit action must pin the same kit SHA');
  return pins[0] ?? null;
}

// secrets.X, secrets['X'], secrets["X"], any case (GitHub expressions are case-insensitive).
const SECRET = /secrets(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\])/gi;
const NOT_MAPPED = (name) => `secret ${name} is not mapped to a kit input (only claude_code_oauth_token, copilot_token, id_key, advisory_token, private_issue_token, redact_terms)`;

// The workflow token: ${{ github.token }} is the preferred reference and is
// not a secrets.* expression. secrets.GITHUB_TOKEN (the built-in) and
// secrets.GH_TOKEN (a user-defined secret, possibly a broader PAT) are allowed
// only on a non-kit step, each with a warning recommending github.token.
const TOKEN_SECRETS = { GITHUB_TOKEN: 'secrets.GITHUB_TOKEN works but ${{ github.token }} is the preferred reference', GH_TOKEN: 'secrets.GH_TOKEN is a user-defined secret (possibly a broader PAT); prefer ${{ github.token }}' };

// Token secrets may appear only on a step that is not a kit action: never in
// job- or workflow-level env (it would reach facts and the model's step) and
// never on a kit step (the kit takes the token itself, as github.token).
function checkTokenPlacement(text, steps, errors, warnings, kitAction) {
  const tokens = (t) => [...t.matchAll(SECRET)].map((m) => (m[1] ?? m[2]).toUpperCase()).filter((n) => n in TOKEN_SECRETS);
  const inSteps = [];
  for (const step of steps) {
    const found = tokens(step);
    if (!found.length) continue;
    if (kitAction(step)) for (const n of new Set(found)) errors.push(`secrets.${n} must not be passed to a kit action (the kit uses github.token itself)`);
    inSteps.push(...found);
  }
  const all = tokens(text);
  for (const n of inSteps) all.splice(all.indexOf(n), 1);
  for (const n of new Set(all)) errors.push(`secrets.${n} is outside any step (job- or workflow-level env reaches facts and the model's step); set it on the step that needs it`);
  for (const n of new Set(tokens(text))) warnings.push(TOKEN_SECRETS[n]);
}

function checkSecrets(text, steps, errors, warnings, kitAction) {
  checkTokenPlacement(text, steps, errors, warnings, kitAction);
  if (/toJSON\s*\(\s*secrets\s*\)/i.test(text)) errors.push('toJSON(secrets) exposes every secret; map each one to its kit input');
  if (/^\s*secrets:\s*inherit\s*$/im.test(text)) errors.push('secrets: inherit passes every secret; map each one to its kit input');
  const names = (t) => [...t.matchAll(SECRET)].map((m) => m[1] ?? m[2]).filter((n) => !(n.toUpperCase() in TOKEN_SECRETS));
  const outside = names(text);
  for (const step of steps) {
    for (const line of step.split('\n')) {
      for (const name of names(line)) {
        outside.splice(outside.indexOf(name), 1);
        const key = new RegExp(`^\\s*([\\w-]+):\\s*\\$\\{\\{\\s*secrets\\.${name}\\s*\\}\\}\\s*$`, 'i').exec(line)?.[1];
        const role = key ? ROLES[key] : null;
        if (!role || !kitAction(step)) errors.push(NOT_MAPPED(name));
        else if (!role.actions.includes(kitAction(step))) errors.push(`${key} may only be passed to ${role.what}`);
      }
    }
  }
  for (const name of outside) errors.push(NOT_MAPPED(name));
}

// The model provider a kit step names: a literal claude or copilot (default
// claude), or "either" for a single ${{ }} expression (a repository or
// organization variable picks it per run): validate then requires the Claude
// token, the Copilot token (or copilot-requests: write), and both sandboxes in
// the pinned kit. Anything else is null (an error).
export function providerOf(step) {
  if (!step) return 'claude';
  const m = /^\s*provider:\s*(.*?)\s*$/m.exec(step);
  if (!m) return 'claude';
  const v = m[1].replace(/^(['"])(.*)\1$/, '$2');
  if (v === 'claude' || v === 'copilot') return v;
  return /^\$\{\{[^{}]+\}\}$/.test(v) ? 'either' : null;
}

// The job-level if: of the job that uses the review action (its folded text up to runs-on).
function jobCondition(text) {
  const at = text.search(/pr-review-kit\/actions\/review@/);
  const before = text.slice(0, at < 0 ? text.length : at);
  const i = before.lastIndexOf('\n    if:');
  if (i < 0) return '';
  const end = before.indexOf('\n    runs-on:', i);
  return before.slice(i, end < 0 ? undefined : end);
}

function checkReviewShape(text, steps, { securityChannel }, errors, warnings, kitAction) {
  const cond = jobCondition(text);
  if (/pull_request_target/.test(text)) errors.push('the review workflow must not use pull_request_target (secrets would reach every PR event)');
  if (!/^\s{2}pull_request:/m.test(text) && !/^on:\s*\[?[^\n]*\bpull_request\b/m.test(text)) errors.push('the review workflow must trigger on pull_request');
  if (!cond.includes('github.event.pull_request.head.repo.full_name == github.repository')) errors.push('the job needs the same-repo guard (forks get no secrets) in its if:');
  if (!cond.includes('!github.event.pull_request.draft')) errors.push('the job must skip draft PRs in its if:');
  if (/types:\s*\[[^\]]*\bclosed\b/.test(text) && !/github\.event\.action != 'closed' \|\| github\.event\.pull_request\.merged/.test(cond)) errors.push("closed PRs need the merged guard: (github.event.action != 'closed' || github.event.pull_request.merged)");
  if (!cond.includes("github.actor != 'dependabot[bot]'")) warnings.push('the job does not skip Dependabot (its runs get no secrets)');
  // A stacked PR's base is another branch's tip; that tip would be the trust SHA.
  if (!/branches:\s*\[?\s*['"]?main\b/.test(text) || !/(github\.base_ref|github\.event\.pull_request\.base\.ref)\s*==\s*'main'/.test(cond)) warnings.push("review only PRs into main: add branches: [main] to the pull_request trigger and github.base_ref == 'main' to the job if: (a stacked PR's trust SHA would be another branch's tip)");
  if (/write-all/.test(text)) errors.push('permissions: write-all is not allowed');
  if (/^\s+contents:\s*write\s*$/m.test(text)) errors.push('the review workflow must not grant contents: write');
  if (!/^\s+pull-requests:\s*write\s*$/m.test(text)) errors.push('permissions need pull-requests: write (to post)');
  if (!/timeout-minutes:\s*\d+/.test(text)) errors.push('the job needs timeout-minutes (spend is bounded)');
  const checkouts = steps.filter((s) => /uses:\s*actions\/checkout@/.test(s));
  if (!checkouts.length) errors.push('the job must check out the PR head');
  if (checkouts.some((s) => !/persist-credentials:\s*false/.test(s))) errors.push('every checkout needs persist-credentials: false');
  if (checkouts[0] && !/fetch-depth:\s*0/.test(checkouts[0])) errors.push('the PR head checkout needs fetch-depth: 0 (facts diffs base...head)');
  for (const a of ['review', 'publish']) if (!steps.some((s) => kitAction(s) === a)) errors.push(`the workflow does not use pr-review-kit/actions/${a}`);
  const reviewStep = steps.find((s) => kitAction(s) === 'review');
  const provider = providerOf(reviewStep);
  if (provider === null) errors.push('the review step\'s provider must be claude, copilot or one ${{ }} expression');
  if (reviewStep && (provider === 'claude' || provider === 'either') && !/^\s*claude_code_oauth_token:/m.test(reviewStep)) errors.push(`provider ${provider === 'either' ? 'set by an expression' : 'claude'} needs claude_code_oauth_token on the review step`);
  if (reviewStep && (provider === 'copilot' || provider === 'either') && !/^\s*copilot_token:/m.test(reviewStep) && !/^\s+copilot-requests:\s*write\s*$/m.test(text)) errors.push(`provider ${provider === 'either' ? 'set by an expression' : 'copilot'} needs copilot_token on the review step, or permissions copilot-requests: write (the workflow token then pays for Copilot)`);
  const pub = steps.find((s) => kitAction(s) === 'publish');
  if (pub && !/if:\s*(\$\{\{\s*)?(always\(\)|!cancelled\(\))/.test(pub)) errors.push('the publish step must run with if: always() (a failed review must never look clean)');
  if (pub && !/trust_sha:\s*\$\{\{\s*steps\.[\w-]+\.outputs\.trust_sha\s*\}\}/.test(pub)) errors.push("publish must receive the review action's trust_sha output");
  if (securityChannel !== 'advisory' && /advisory_token:/.test(pub ?? '')) warnings.push(`advisory_token is passed but the security channel is ${securityChannel}`);
  if (securityChannel === 'private-repo-issue' && !/private_repo:\s*\$\{\{\s*vars\./.test(pub ?? '')) errors.push('private-repo-issue needs private_repo from a repository variable (vars.*), never a literal');
}

// kind: "review" (all rules) or "learn" (pins and secret roles only).
export function checkWorkflow(yml, { kind = 'review', securityChannel = 'advisory', kitOwner = KIT_OWNER } = {}) {
  const kit = (step) => kitAction(step, kitOwner);
  const errors = [];
  const warnings = [];
  const text = stripComments(yml);
  const steps = stepsOf(text);
  const kitSha = checkUses(text, errors);
  checkSecrets(text, steps, errors, warnings, kit);
  if (kind === 'review') checkReviewShape(text, steps, { securityChannel }, errors, warnings, kit);
  const provider = providerOf(steps.find((s) => kit(s) === (kind === 'learn' ? 'learn' : 'review')));
  return { errors, warnings, kitSha, steps, text, provider };
}

const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

// The kit commit a consumer pins: it exists, is on the kit's main branch (no
// imposter commit from a fork), and its actions carry the sandbox (with
// provider copilot, the Copilot one too).
export function checkKitPin(sha, kitDir, { provider = 'claude' } = {}) {
  const errors = [];
  try {
    git(['cat-file', '-e', `${sha}^{commit}`], kitDir);
  } catch {
    return [`kit pin ${sha} is not a commit in the kit repository`];
  }
  try {
    git(['merge-base', '--is-ancestor', sha, 'main'], kitDir);
  } catch {
    errors.push(`kit pin ${sha} is not reachable from the kit's main branch`);
  }
  const show = (p) => {
    try {
      return git(['show', `${sha}:${p}`], kitDir);
    } catch {
      return '';
    }
  };
  const review = show('actions/review/action.yml');
  const required = [
    ['--setting-sources user', 'the review model must run with --setting-sources user'],
    ['- name: Neutralize PR head', 'the review action must neutralize the PR head'],
    [',Skill,', 'the review model must be denied the Skill tool'],
    ['Read(./.claude-pr/**)', 'the review model must be denied .claude-pr/'],
    ['--strict-mcp-config', 'the review model must run with --strict-mcp-config'],
    ['"disableAllHooks": true', 'hooks must be disabled for the review model'],
  ];
  for (const [needle, msg] of required) if (!review.includes(needle)) errors.push(`kit ${sha.slice(0, 7)}: ${msg}`);
  const learn = show('actions/learn/action.yml');
  for (const [needle, msg] of [['--setting-sources user', 'the distill model must run with --setting-sources user'], [',Skill,', 'the distill model must be denied the Skill tool'], ['- name: Default branch only', 'the learn action must refuse non-default branches']]) if (!learn.includes(needle)) errors.push(`kit ${sha.slice(0, 7)}: ${msg}`);
  if (provider === 'copilot' || provider === 'either') {
    const runner = show('engine/copilot.mjs');
    const needed = [
      [review.includes('- name: Review (Copilot)'), 'the review action has no Copilot provider'],
      [runner.includes("'--no-custom-instructions'"), 'the Copilot model must run with --no-custom-instructions'],
      [runner.includes("'--disable-builtin-mcps'"), 'the Copilot model must run with --disable-builtin-mcps'],
      [runner.includes('`--available-tools=${MODEL_TOOLS.join'), 'the Copilot model must run with an --available-tools allowlist'],
      [show('engine/copilot-cli/package-lock.json').includes('"integrity"'), 'the Copilot CLI must be pinned by a lockfile with integrity hashes'],
    ];
    for (const [ok, msg] of needed) if (!ok) errors.push(`kit ${sha.slice(0, 7)}: ${msg}`);
  }
  if (!show('actions/propose/action.yml').includes('- name: Default branch only')) errors.push(`kit ${sha.slice(0, 7)}: the propose action must refuse non-default branches`);
  for (const a of ['review', 'publish', 'learn', 'propose']) {
    const yml = show(`actions/${a}/action.yml`);
    for (const m of yml.matchAll(/uses:\s*([^\s#]+)/g)) if (!SHA_RE.test(m[1].split('@')[1] ?? '')) errors.push(`kit ${sha.slice(0, 7)}: actions/${a} uses ${m[1]} unpinned`);
  }
  return errors;
}
