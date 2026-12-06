// validate for the optional learning workflow: the job holding the model's
// token has no write permission, the job with the write token has no secret
// and no model, and both pin the same kit SHA as the review workflow.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkKitPin, checkWorkflow, providerOf, stepsOf, stripComments } from '../lib/workflow-check.mjs';

// The text of each job, split at two-space-indented job ids under "jobs:".
function jobsOf(yml) {
  const start = yml.search(/^jobs:\s*$/m);
  if (start < 0) return [];
  return yml.slice(start).split(/\n(?= {2}[\w-]+:\s*$)/m).slice(1);
}

export function validateLearnWorkflow(root, project, { errors, kitDir = false }) {
  const path = project.config.learnWorkflowPath;
  if (!path || !existsSync(join(root, path))) return;
  const r = checkWorkflow(readFileSync(join(root, path), 'utf8'), { kind: 'learn', kitOwner: project.config.kitOwner });
  errors.push(...r.errors.map((e) => `learning workflow: ${e}`));
  const wf = r.text;
  const sha = r.kitSha;
  for (const a of ['learn', 'propose']) if (!new RegExp(`pr-review-kit/actions/${a}@`).test(wf)) errors.push(`the learning workflow does not use pr-review-kit/actions/${a}`);
  const review = existsSync(join(root, project.config.workflowPath)) ? readFileSync(join(root, project.config.workflowPath), 'utf8') : '';
  const reviewSha = /pr-review-kit\/actions\/review@(\S+)/.exec(review)?.[1];
  if (sha && reviewSha && sha !== reviewSha) errors.push('the learning workflow must pin the same kit SHA as the review workflow');
  // The review workflow's pin check covers its own provider; a Copilot learn
  // step beside a Claude review step needs the Copilot sandbox checked too.
  const reviewProvider = providerOf(stepsOf(stripComments(review)).find((x) => /pr-review-kit\/actions\/review@/.test(x)));
  if (sha && r.provider && r.provider !== 'claude' && reviewProvider === 'claude' && kitDir && existsSync(join(kitDir, '.git'))) errors.push(...checkKitPin(sha, kitDir, { provider: r.provider }).map((e) => `learning workflow: ${e}`));
  // Line-based (no backtracking regex): the block under a top-level key.
  const block = (key) => {
    const lines = wf.split('\n');
    const at = lines.findIndex((l) => l.startsWith(`${key}:`));
    if (at < 0) return { inline: '', body: [] };
    const body = [];
    for (const l of lines.slice(at + 1)) {
      if (l.trim() && !/^\s/.test(l)) break;
      body.push(l);
    }
    return { inline: lines[at].slice(key.length + 1).trim(), body };
  };
  const on = block('on');
  const triggers = on.inline ? on.inline.replace(/[[\]]/g, '').split(',').map((t) => t.trim()).filter(Boolean) : on.body.map((l) => /^ {2}([\w-]+):/.exec(l)?.[1]).filter(Boolean);
  if (!triggers.length || triggers.some((t) => !['schedule', 'workflow_dispatch'].includes(t))) errors.push('the learning workflow must trigger on schedule and workflow_dispatch only');
  if (/write-all/.test(wf)) errors.push('learning workflow: permissions: write-all is not allowed');
  const perms = block('permissions');
  if (/write/.test(perms.inline) || perms.body.some((l) => /write/.test(l))) errors.push('learning workflow: no workflow-level write permission (grant contents/pull-requests write to the propose job only)');
  for (const step of r.steps.filter((x) => /uses:\s*actions\/checkout@/.test(x))) {
    if (!/ref:\s*\$\{\{\s*github\.event\.repository\.default_branch\s*\}\}/.test(step)) errors.push('learning workflow: every checkout needs ref: ${{ github.event.repository.default_branch }}');
    if (!/persist-credentials:\s*false/.test(step)) errors.push('learning workflow: every checkout needs persist-credentials: false');
  }
  for (const job of jobsOf(wf)) {
    // id-token (claude-code-action's OIDC) and, for Copilot, copilot-requests
    // (the workflow token pays for the model) grant no repository write.
    const exempt = r.provider === 'claude' ? /id-token:\s*write/g : /(id-token|copilot-requests):\s*write/g;
    if (/pr-review-kit\/actions\/learn@/.test(job) && /\b[\w-]+:\s*write\b/.test(job.replace(exempt, ''))) errors.push('the learn job must not have write permissions (it runs the model)');
    if (/pr-review-kit\/actions\/learn@/.test(job) && (r.provider === 'copilot' || r.provider === 'either') && !/^\s*copilot_token:/m.test(job) && !/^\s+copilot-requests:\s*write\s*$/m.test(job)) errors.push('learning workflow: provider copilot needs copilot_token on the learn step, or copilot-requests: write on the learn job');
    if (/pr-review-kit\/actions\/propose@/.test(job) && /secrets\./.test(job)) errors.push('the propose job must not receive secrets');
    if (/pr-review-kit\/actions\/propose@/.test(job) && /claude-code-action|actions\/learn@/.test(job)) errors.push('the propose job must not run a model');
  }
}
