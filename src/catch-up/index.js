import { readSnapshotFile, RecoveryError } from '../recovery-input.js';
import { assessRecovery } from '../recovery.js';
import { githubSnapshot, queryGitHub } from './github.js';
import { parseCatchUp, parseCatchUpJson, parseTarget } from './input.js';

function time(at) {
  return at.replace(/\.0+Z$/, 'Z');
}

function outsideThread({ pr, issues }) {
  if (!issues) return 'Linked issue coverage is incomplete.';
  if (!issues.length) return 'No closing issues reported.';
  const [latest] = issues;
  const newer = latest.updatedAt > pr.updatedAt;
  const comment = latest.commentAt && latest.commentAt > pr.updatedAt;
  const event = comment ? latest.reproduction ? 'new reproduction' : 'new comment' : 'updated';
  const when = time(comment ? latest.commentAt : latest.updatedAt);
  return `${latest.id} ${latest.state} ${event} ${when} | ${newer ? 'after' : 'no later than'} PR activity ${time(pr.updatedAt)}`;
}

function advice(decision, why, gap, next) {
  return { decision, why, gap, next };
}

function decide({ pr, ciState, issues, intentStatus, snapshot }) {
  const { intent, isDraft, mergeStateStatus, unresolvedThreads } = snapshot;
  const { status, evidence } = assessRecovery(pr);
  const latest = issues?.[0];
  const repro = latest?.reproduction && latest.state === 'OPEN';
  const response = pr.latestResponse?.kind;
  if (status === 'LANDED') {
    return advice('ALREADY_HANDLED', pr.state === 'MERGED' ? 'The PR merged.' : 'Head and base are identical.',
      'Shipping is unverified.', 'Check the release record for this change.');
  }
  if (intentStatus === 'STALE') {
    return advice('UNKNOWN', 'Intent predates activity or refers to different pins.',
      'Current scope is unclear.', 'Recheck intent against both tips and the latest issue activity.');
  }
  if (response === 'DECLINED' || intent?.kind === 'DECLINED' || intent?.kind === 'HOLD') {
    return advice('WAIT', intent?.kind === 'HOLD' ? 'Maintainers put the work on hold.' : 'Maintainers declined this approach.',
      'No go-ahead to resume.', 'Leave the work paused until maintainers change direction.');
  }
  if (pr.supersededBy && (intent?.kind !== 'VERIFIED_REPLACEMENT' || !issues)) {
    return advice('UNKNOWN', 'A replacement is reported but evidence is incomplete.',
      'Equivalent behavior is unverified.', 'Compare the replacement on the pinned base with the original requirement.');
  }
  if (intent?.kind === 'VERIFIED_REPLACEMENT') {
    return advice('ALREADY_HANDLED', 'The snapshot confirms coverage on base by ' + pr.supersededBy.slice(0, 12) + '.',
      'Shipping is unverified.', 'Check the release record for the replacement.');
  }
  if (status === 'CLOSED') {
    return advice('WAIT', 'The PR closed without a merge.', 'Resolution is unknown.', 'Check the closure rationale before resuming.');
  }
  if (intent?.kind === 'COMPETING_OPEN') {
    return advice('WAIT', intent.otherPr + ' addresses related work and is still open.',
      'Replacement is unverified.', 'Compare the two approaches with the current requirement.');
  }
  if (ciState === 'STALE') {
    return advice('UNKNOWN', 'CI belongs to a different head.', 'Current CI is unknown.', 'Check results for the displayed head.');
  }
  if (!issues || unresolvedThreads === undefined || pr.reviewDecision === 'UNKNOWN') {
    return advice('UNKNOWN', 'The snapshot is incomplete.', !issues ? 'Linked issues are unknown.' : 'Review evidence is incomplete.',
      !issues ? 'Check the linked issues on GitHub.' : 'Check outstanding reviews on the PR.');
  }
  if (intent?.kind === 'API_CHANGED' || intent?.kind === 'DESIGN_CHANGED') {
    const change = intent.kind === 'API_CHANGED' ? 'API' : 'design';
    return advice('REVISE', 'The ' + change + ' changed. Rebasing alone cannot address it.',
      'The old approach needs review.', 'Compare the proposed fix with the current ' + change + '.');
  }
  if (pr.reviewDecision === 'CHANGES_REQUESTED' || unresolvedThreads || response === 'REQUESTED_UPDATE') {
    return advice('REVISE', 'A review or maintainer request remains open.',
      'The requested change needs verification.', 'Compare the outstanding request with the pinned head.');
  }
  if (status === 'NO_CHANGES' || (evidence.overlapFiles?.length && !intent)) {
    return advice('UNKNOWN', status === 'NO_CHANGES' ? 'No net file changes were reported.' : 'Upstream changed overlapping paths.',
      'Behavioral equivalence is unverified.', 'Compare the intended behavior on head and base.');
  }
  const unreviewed = issues.find((issue) => issue.updatedAt > pr.updatedAt &&
    !(issue.reproduction && issue.state === 'OPEN' && issue.commentAt === issue.updatedAt));
  if (unreviewed && !intent) {
    return advice('UNKNOWN', 'Linked issue activity is newer than the PR.',
      'The impact on scope is unknown.', 'Read ' + unreviewed.id + ' for a new reproduction or requirement.');
  }
  if (ciState === 'FAILURE' || ciState === 'ERROR') {
    return advice('REVISE', 'CI failed on this head.', 'The cause is unknown.', 'Inspect the first failing check for this commit.');
  }
  if (ciState === 'PENDING' || ciState === 'EXPECTED') {
    return advice('WAIT', 'CI has no final result.', 'Checks are outstanding.', 'Wait for the head checks to finish.');
  }
  if (pr.reviewDecision === 'REVIEW_REQUIRED' || isDraft || ['BLOCKED', 'DRAFT'].includes(mergeStateStatus)) {
    return advice('WAIT', isDraft ? 'The PR is a draft.' : 'GitHub reports a review or merge restriction.',
      'A requirement is outstanding.', 'Check the remaining requirement on the PR.');
  }
  if (pr.mergeable === 'CONFLICTING' || mergeStateStatus === 'DIRTY' || pr.conflictFiles?.length) {
    return advice('UNKNOWN', 'A conflict alone says nothing about scope.',
      'The remaining change is unclear.', 'Compare both sides with the current requirement before resolving conflicts.');
  }
  if (ciState !== 'SUCCESS' || isDraft !== false || pr.mergeable !== 'MERGEABLE' || mergeStateStatus !== 'CLEAN' ||
      (pr.reviewDecision !== 'APPROVED' && !intent && !repro)) {
    return advice('UNKNOWN', 'There is too little evidence to resume.',
      'The current need or checks are unconfirmed.', 'Verify the reported behavior against the pinned base.');
  }
  return advice('CONTINUE', repro ? 'An open issue has a confirmed reproduction.' : 'Current review or scope evidence supports further work.',
    'Behavior on these commits is unverified.', repro ? 'Compare the reproduction on base and head.' : 'Compare the intended behavior on base and head.');
}

export function buildCatchUp(snapshot, source) {
  const data = parseCatchUp(snapshot);
  const { pr, ciState, issues, intentStatus } = data;
  return {
    schemaVersion: 1, source, id: pr.id, ...decide(data), outside: outsideThread(data),
    ciState, intentStatus, shipped: 'UNKNOWN',
    newerIssues: issues?.filter((issue) => issue.updatedAt > pr.updatedAt).map((issue) => issue.id) ?? null,
    snapshot,
  };
}

export function formatCatchUp(report) {
  const { id, source, decision, why, outside, gap, next, ciState, snapshot } = report;
  const { asOf, prs: [pr], unresolvedThreads, mergeStateStatus } = snapshot;
  return [
    `${decision}  ${id} | ${why}`,
    'Outside  ' + outside,
    `Proof  ${source} ${time(asOf)} | ${pr.state} ${mergeStateStatus ?? 'UNKNOWN'} | head ${pr.headOid.slice(0, 12)} base ${pr.baseOid.slice(0, 12)}` +
      ` | CI ${ciState} | review ${pr.reviewDecision ?? 'UNKNOWN'} (${unresolvedThreads ?? '?'} unresolved)`,
    `Gap  ${gap} | Next  ${next}`,
  ].join('\n');
}

export async function readCatchUp({ input, demo }, targets, execGh) {
  const target = parseTarget(targets[0]);
  if (targets.length + Number(input !== undefined) + Number(Boolean(demo)) !== 1 || (targets.length && !target)) {
    throw new RecoveryError('USAGE', 'Use catch-up owner/repo#number, catch-up --demo or catch-up --input <file> [--json].');
  }
  if (target) {
    const stdout = await queryGitHub(target, execGh);
    try {
      return buildCatchUp(githubSnapshot(target, stdout), 'github');
    } catch {
      throw new RecoveryError('GITHUB_RESPONSE', 'Could not verify GitHub evidence for this PR. Check the target and retry.');
    }
  }
  const snapshot = readSnapshotFile(input, new URL('./demo.json', import.meta.url), parseCatchUpJson);
  return buildCatchUp(snapshot, demo ? 'demo' : 'input');
}
