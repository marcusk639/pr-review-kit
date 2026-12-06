// Whether a run produced a completed review, and how publish labels it.
import { validateFindings } from './render.mjs';
import { isObject, strings } from './prior.mjs';
import { activeProject } from './config.mjs';

const CONF = ['low', 'medium', 'high'];
export const WORKFLOW_EDITED = 'workflow-edited';

// Claude Code and Copilot CLI wordings (Copilot: 429s, exhausted premium requests or quota).
const RATE_RE = /rate.?limit|usage limit|quota exceeded|exceeded your [\w -]{0,40}(quota|allowance|limit)|premium requests?[\w -]{0,40}(exhausted|limit|exceeded)|\bHTTP\/?[\d.]* 429\b|\bstatus(?: code)?:? 429\b|\b429 Too Many Requests/i;
// Only the tail holds the final result; earlier turns may quote PR code about rate limiting.
const LOG_TAIL = 4000;

export function failureReason(executionLog) {
  const tail = String(executionLog ?? '').slice(-LOG_TAIL);
  return RATE_RE.test(tail) ? 'rate-limited' : 'failed';
}

// The validated findings of a completed review, or null when publish will show
// the failure banner instead (reason: why, when it is not the action's own
// failure). Completed means the action succeeded on a tier that ran the model,
// findings.json parses and says complete: true (the model's last write, so a
// run cut off at its turn limit never passes), and summary.md exists
// (narrative null means it does not). Shared by composeBody, inline posting
// and advisory delivery.
// A finding a trusted maintainer 👎'd on this PR (state.feedback.rejectedSlugs)
// is not re-raised unless the model says why it is materially worse
// (reraise). Critical and security findings are never dropped here.
const keepRejected = (f) => Boolean(f.reraise) || f.security || f.severity === 'Critical';

export function completion(state, findingsText, outcome, narrative) {
  if (!isObject(state) || outcome !== 'success' || state.tier === 'none') return { findings: null, reason: null, suppressed: 0 };
  const parsed = validateFindings(findingsText ?? '');
  // No findings from a PR that edits the review workflow: claude-code-action
  // skipped the model (it runs only the default branch's workflow). Facts sets
  // workflowEdited only for the Claude provider.
  if (!parsed.ok) return { findings: null, reason: state.workflowEdited === true ? WORKFLOW_EDITED : null, suppressed: 0 };
  if (parsed.value.complete !== true || narrative === null) return { findings: null, reason: 'incomplete', suppressed: 0 };
  const rejected = new Set(strings(state.feedback?.rejectedSlugs));
  const kept = parsed.value.findings.filter((f) => !rejected.has(f.slug) || keepRejected(f));
  // config.classes[].minConfidence: below the floor is not shown (Critical and security always are).
  const floor = new Map(activeProject().config.classes.filter((k) => k.minConfidence).map((k) => [k.id, CONF.indexOf(k.minConfidence)]));
  const shown = kept.filter((f) => f.security || f.severity === 'Critical' || !floor.has(f.class) || CONF.indexOf(f.confidence) >= floor.get(f.class));
  return { findings: { ...parsed.value, findings: shown }, reason: null, suppressed: parsed.value.findings.length - kept.length, belowFloor: kept.length - shown.length };
}

export const completedFindings = (...args) => completion(...args).findings;

// Facts failed, or OUT/pr.diff holds only the "unavailable" stand-in or was
// cut at its size cap: the model reviewed without all of the material, so the
// review is labelled partial.
export const isPartial = (s) => s.prDiffAvailable === false || s.prDiffTruncated === true || strings(s.unavailableChecks).includes('facts');

export function outcomeLabel(snapshot, rest) {
  if (!isObject(snapshot)) return 'review did not complete (no trusted state)';
  if (snapshot.tier === 'none' && rest.outcome === 'skipped') return 'no change since the last review';
  const { findings, reason } = completion(snapshot, rest.findingsText, rest.outcome, rest.narrative);
  if (reason === WORKFLOW_EDITED) return 'not reviewed (the PR edits the review workflow)';
  if (!findings) return `review did not complete (${reason ?? failureReason(rest.executionLog)})`;
  return isPartial(snapshot) ? 'partial review' : 'complete review';
}
