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
  'CANCELLED',
  'STALE',
]);

const PASSING_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

const PENDING_STATUSES = new Set([
  'IN_PROGRESS',
  'QUEUED',
  'WAITING',
  'PENDING',
  'REQUESTED',
]);

function connectionItems(connection) {
  if (Array.isArray(connection)) return connection;
  return Array.isArray(connection?.nodes) ? connection.nodes : [];
}

function completeConnection(connection) {
  return Array.isArray(connection) || (
    Array.isArray(connection?.nodes) && connection.pageInfo?.hasNextPage === false
  );
}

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
      status: state === 'PENDING' || state === 'EXPECTED' ? 'PENDING' : 'COMPLETED',
      conclusion: state,
      url: check.targetUrl || check.detailsUrl || '',
    };
  }

  return null;
}

function isFailingCheck(check) {
  return check.status === 'COMPLETED' && FAILING_CONCLUSIONS.has(check.conclusion);
}

function isPendingCheck(check) {
  return PENDING_STATUSES.has(check.status) || check.conclusion === 'PENDING';
}

/**
 * Return failing checks from statusCheckRollup.
 */
export function extractFailingChecks(statusCheckRollup) {
  return connectionItems(statusCheckRollup).map(normalizeCheck).filter(
    (check) => check && isFailingCheck(check)
  );
}

/**
 * Return pending or in-progress checks from statusCheckRollup.
 */
export function extractPendingChecks(statusCheckRollup) {
  return connectionItems(statusCheckRollup).map(normalizeCheck).filter(
    (check) => check && isPendingCheck(check)
  );
}

/**
 * Return unresolved review threads with normalized comment details.
 */
export function extractUnresolvedThreads(reviewThreads) {
  const unresolved = [];
  for (const thread of connectionItems(reviewThreads)) {
    if (thread?.isResolved !== false) continue;
    const comments = connectionItems(thread.comments).map((c) => ({
      author: c?.author?.login || (typeof c?.author === 'string' ? c.author : 'unknown'),
      body: typeof c?.body === 'string' ? c.body.trim() : '',
      createdAt: c?.createdAt || null,
    }));

    unresolved.push({
      id: thread.id || null,
      path: thread.path || null,
      line: thread.line ?? thread.originalLine ?? null,
      isOutdated: Boolean(thread.isOutdated),
      comments,
      commentsComplete: completeConnection(thread.comments),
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
  const reviewAllowsReady = reviewDecision === 'APPROVED' || pr.reviewDecision === null;
  const unresolvedThreads = extractUnresolvedThreads(pr.reviewThreads);
  const failingChecks = extractFailingChecks(pr.statusCheckRollup);
  const pendingChecks = extractPendingChecks(pr.statusCheckRollup);
  const checksComplete = pr.checksComplete !== false && completeConnection(pr.statusCheckRollup) &&
    connectionItems(pr.statusCheckRollup).every((raw) => {
      const check = normalizeCheck(raw);
      return check && (isFailingCheck(check) || isPendingCheck(check) || (
        check.status === 'COMPLETED' && PASSING_CONCLUSIONS.has(check.conclusion)
      ));
    });
  const reviewThreadsComplete = pr.reviewThreadsComplete !== false && completeConnection(pr.reviewThreads) &&
    connectionItems(pr.reviewThreads).every((thread) => typeof thread?.isResolved === 'boolean');

  const evidenceIssues = pr.evidenceIssues || [];
  const reasons = [...evidenceIssues];
  if (mergeable === 'CONFLICTING') reasons.push('mergeable=CONFLICTING');
  if (mergeStateStatus === 'DIRTY') reasons.push('mergeStateStatus=DIRTY');
  if (hasChangesRequested) reasons.push('reviewDecision=CHANGES_REQUESTED');
  if (unresolvedThreads.length > 0) {
    reasons.push(`${unresolvedThreads.length} unresolved review thread(s)`);
  }
  if (failingChecks.length > 0) {
    reasons.push(`${failingChecks.length} failing check(s)`);
  }
  if (pendingChecks.length > 0) reasons.push(`${pendingChecks.length} pending check(s)`);
  if (!checksComplete) reasons.push('Check evidence is incomplete or inconclusive');
  if (!reviewThreadsComplete) reasons.push('Review thread evidence is incomplete');

  let classification = CLASSIFICATIONS.WAITING;

  if (isConflicting) {
    classification = CLASSIFICATIONS.MERGE_CONFLICT;
  } else if (hasChangesRequested || unresolvedThreads.length > 0) {
    classification = CLASSIFICATIONS.NEEDS_REWORK;
  } else if (failingChecks.length > 0) {
    classification = CLASSIFICATIONS.CI_RED;
  } else if (
    pr.isDraft === false &&
    mergeable === 'MERGEABLE' &&
    mergeStateStatus === 'CLEAN' &&
    reviewAllowsReady &&
    checksComplete &&
    reviewThreadsComplete &&
    pendingChecks.length === 0 &&
    evidenceIssues.length === 0
  ) {
    classification = CLASSIFICATIONS.READY;
    reasons.push('GitHub reports a clean merge state with no blocking reviews or checks');
  } else {
    if (pr.isDraft === true) reasons.push('draft PR');
    else if (pr.isDraft !== false) reasons.push('Draft status is unknown');
    if (mergeable !== 'MERGEABLE') reasons.push(`mergeable=${mergeable || 'UNKNOWN'}`);
    if (mergeStateStatus !== 'CLEAN') reasons.push(`mergeStateStatus=${mergeStateStatus || 'UNKNOWN'}`);
    if (!reviewAllowsReady) reasons.push(`reviewDecision=${reviewDecision || 'UNKNOWN'}`);
  }

  return {
    classification,
    priority: PRIORITY_ORDER[classification],
    reasons,
    failingChecks,
    pendingChecks,
    unresolvedThreads,
    checksComplete,
    reviewThreadsComplete,
  };
}
