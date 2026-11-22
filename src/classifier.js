/**
 * PR classification and blocker extraction.
 */

export const CLASSIFICATIONS = Object.freeze({
  NEEDS_REWORK: 'NEEDS_REWORK',
  MERGE_CONFLICT: 'MERGE_CONFLICT',
  CI_RED: 'CI_RED',
  READY: 'READY',
  WAITING: 'WAITING',
});

export const PRIORITY_ORDER = Object.freeze({
  [CLASSIFICATIONS.NEEDS_REWORK]: 1,
  [CLASSIFICATIONS.MERGE_CONFLICT]: 2,
  [CLASSIFICATIONS.CI_RED]: 3,
  [CLASSIFICATIONS.READY]: 4,
  [CLASSIFICATIONS.WAITING]: 5,
});

export const NEEDS_ACTION_SET = new Set([
  CLASSIFICATIONS.NEEDS_REWORK,
  CLASSIFICATIONS.MERGE_CONFLICT,
  CLASSIFICATIONS.CI_RED,
]);

const FAILING_CONCLUSIONS = new Set([
  'FAILURE',
  'ERROR',
  'TIMED_OUT',
  'ACTION_REQUIRED',
  'STARTUP_FAILURE',
]);

const FAILING_CONTEXT_STATES = new Set(['FAILURE', 'ERROR']);

const PENDING_STATUSES = new Set([
  'IN_PROGRESS',
  'QUEUED',
  'WAITING',
  'PENDING',
  'REQUESTED',
]);

/**
 * Normalize check items from either CheckRun or StatusContext objects.
 */
function normalizeCheck(check) {
  if (!check || typeof check !== 'object') return null;

  // CheckRun shape (has conclusion / status / name)
  if ('conclusion' in check || 'status' in check) {
    return {
      name: check.name || check.context || 'unnamed-check',
      status: String(check.status || '').toUpperCase(),
      conclusion: String(check.conclusion || '').toUpperCase(),
      url: check.detailsUrl || check.targetUrl || '',
    };
  }

  // StatusContext shape (has state / context)
  if ('state' in check || 'context' in check) {
    const state = String(check.state || '').toUpperCase();
    return {
      name: check.context || check.name || 'unnamed-status',
      status: state === 'PENDING' ? 'PENDING' : 'COMPLETED',
      conclusion: state,
      url: check.targetUrl || check.detailsUrl || '',
    };
  }

  return null;
}

/**
 * Return failing checks from statusCheckRollup.
 */
export function extractFailingChecks(statusCheckRollup) {
  const items = Array.isArray(statusCheckRollup)
    ? statusCheckRollup
    : statusCheckRollup?.nodes || [];

  const failing = [];
  for (const raw of items) {
    const check = normalizeCheck(raw);
    if (!check) continue;
    if (
      FAILING_CONCLUSIONS.has(check.conclusion) ||
      FAILING_CONTEXT_STATES.has(check.conclusion)
    ) {
      failing.push(check);
    }
  }
  return failing;
}

/**
 * Return pending or in-progress checks from statusCheckRollup.
 */
export function extractPendingChecks(statusCheckRollup) {
  const items = Array.isArray(statusCheckRollup)
    ? statusCheckRollup
    : statusCheckRollup?.nodes || [];

  const pending = [];
  for (const raw of items) {
    const check = normalizeCheck(raw);
    if (!check) continue;
    if (PENDING_STATUSES.has(check.status) || check.conclusion === 'PENDING') {
      pending.push(check);
    }
  }
  return pending;
}

/**
 * Return unresolved review threads with normalized comment details.
 */
export function extractUnresolvedThreads(reviewThreads) {
  const items = Array.isArray(reviewThreads)
    ? reviewThreads
    : reviewThreads?.nodes || [];

  const unresolved = [];
  for (const thread of items) {
    if (!thread || thread.isResolved) continue;
    const rawComments = Array.isArray(thread.comments)
      ? thread.comments
      : thread.comments?.nodes || [];

    const comments = rawComments.map((c) => ({
      author: c?.author?.login || c?.author || 'unknown',
      body: (c?.body || '').trim(),
      createdAt: c?.createdAt || null,
    }));

    unresolved.push({
      id: thread.id || null,
      path: thread.path || null,
      line: thread.line ?? thread.originalLine ?? null,
      isOutdated: Boolean(thread.isOutdated),
      comments,
    });
  }
  return unresolved;
}

/**
 * Classify a PR into NEEDS_REWORK, MERGE_CONFLICT, CI_RED, READY, or WAITING.
 */
export function classifyPr(pr) {
  const mergeable = String(pr.mergeable || '').toUpperCase();
  const mergeStateStatus = String(pr.mergeStateStatus || '').toUpperCase();
  const reviewDecision = String(pr.reviewDecision || '').toUpperCase();

  const isConflicting =
    mergeable === 'CONFLICTING' || mergeStateStatus === 'DIRTY';
  const hasChangesRequested = reviewDecision === 'CHANGES_REQUESTED';
  const unresolvedThreads = extractUnresolvedThreads(pr.reviewThreads);
  const failingChecks = extractFailingChecks(pr.statusCheckRollup);
  const pendingChecks = extractPendingChecks(pr.statusCheckRollup);

  const reasons = [];
  if (isConflicting) reasons.push(`mergeable=${mergeable || mergeStateStatus}`);
  if (hasChangesRequested) reasons.push('reviewDecision=CHANGES_REQUESTED');
  if (unresolvedThreads.length > 0) {
    reasons.push(`${unresolvedThreads.length} unresolved review thread(s)`);
  }
  if (failingChecks.length > 0) {
    reasons.push(`${failingChecks.length} failing check(s)`);
  }

  let classification = CLASSIFICATIONS.WAITING;

  if (isConflicting) {
    classification = CLASSIFICATIONS.MERGE_CONFLICT;
  } else if (hasChangesRequested || unresolvedThreads.length > 0) {
    classification = CLASSIFICATIONS.NEEDS_REWORK;
  } else if (failingChecks.length > 0) {
    classification = CLASSIFICATIONS.CI_RED;
  } else if (
    !pr.isDraft &&
    pendingChecks.length === 0 &&
    (reviewDecision === 'APPROVED' || mergeStateStatus === 'CLEAN')
  ) {
    classification = CLASSIFICATIONS.READY;
    reasons.push(
      reviewDecision === 'APPROVED'
        ? 'approved and checks passing'
        : 'clean merge state'
    );
  } else {
    if (pr.isDraft) reasons.push('draft PR');
    if (pendingChecks.length > 0) {
      reasons.push(`${pendingChecks.length} pending check(s)`);
    }
    if (reviewDecision === 'REVIEW_REQUIRED') {
      reasons.push('review required');
    }
  }

  return {
    classification,
    priority: PRIORITY_ORDER[classification],
    reasons,
    failingChecks,
    pendingChecks,
    unresolvedThreads,
  };
}
