import { CLASSIFICATIONS } from './classifier.js';

/**
 * Build a structured, agent-ready brief object from a hydrated PR record.
 */
export function buildBrief(pr) {
  const hasConflict =
    String(pr.mergeable || '').toUpperCase() === 'CONFLICTING' ||
    String(pr.mergeStateStatus || '').toUpperCase() === 'DIRTY';

  const branchMatches = Boolean(
    pr.headRef && pr.localBranch && pr.headRef === pr.localBranch
  );
  const checkoutMatch = pr.checkoutMatch || (pr.localPath ? 'unverified' : null);

  const suggestedActions = ['Refresh GitHub status and verify the PR head before acting on this snapshot'];
  if (pr.localPath) {
    suggestedActions.push(`Check HEAD and remotes at ${pr.localPath}; do not rely on branch names alone`);
  } else if (pr.headRepo) {
    suggestedActions.push(`No local checkout matched the scan; look for the PR head in ${pr.headRepo}`);
  }

  if (hasConflict) {
    const base = pr.baseRef ? `${pr.repo}:${pr.baseRef}` : `the base branch in ${pr.repo}`;
    suggestedActions.push(
      `Resolve conflicts against ${base} after confirming the PR head and base remote`
    );
  }

  if (pr.unresolvedThreads?.length > 0) {
    suggestedActions.push(
      `Address ${pr.unresolvedThreads.length} unresolved review thread(s) and reply/resolve after fixing`
    );
  } else if (pr.reviewDecision === 'CHANGES_REQUESTED') {
    suggestedActions.push('Address requested changes from reviewers');
  }

  if (pr.failingChecks?.length > 0) {
    const names = pr.failingChecks.map((c) => c.name).join(', ');
    suggestedActions.push(`Inspect affected CI check(s) and determine whether a fix or rerun is needed: ${names}`);
  }

  if (pr.classification === CLASSIFICATIONS.READY) {
    suggestedActions.push('READY in this snapshot only; confirm current merge requirements on GitHub');
  } else if (pr.classification === CLASSIFICATIONS.WAITING) {
    suggestedActions.push('Check the waiting reasons and confirm any missing evidence on GitHub');
  }

  return {
    id: pr.id,
    repo: pr.repo,
    number: pr.number,
    title: pr.title,
    url: pr.url,
    author: pr.author,
    classification: pr.classification,
    priority: pr.priority,
    isDraft: pr.isDraft,
    localPath: pr.localPath || null,
    headOid: pr.headOid || null,
    branches: {
      head: pr.headRef || null,
      base: pr.baseRef || null,
      local: pr.localBranch || null,
      branchMatches,
      headRepo: pr.headRepo || null,
      headOid: pr.headOid || null,
      localHeadOid: pr.localHeadOid || null,
      checkoutMatch,
    },
    mergeState: {
      mergeable: pr.mergeable || 'UNKNOWN',
      mergeStateStatus: pr.mergeStateStatus || 'UNKNOWN',
      hasConflict,
    },
    reviewDecision: pr.reviewDecision || null,
    reasons: pr.reasons || [],
    failingChecks: pr.failingChecks || [],
    labReceipts: pr.labReceipts || [],
    pendingChecks: pr.pendingChecks || [],
    unresolvedThreads: pr.unresolvedThreads || [],
    checksComplete: pr.checksComplete === true,
    reviewThreadsComplete: pr.reviewThreadsComplete === true,
    evidenceIssues: pr.evidenceIssues || [],
    suggestedActions,
    syncedAt: pr.syncedAt || null,
  };
}

/**
 * Format a brief object as structured text ready to hand to a coding agent.
 */
export function formatBriefText(brief) {
  const lines = [];
  lines.push(`# PR Brief: ${brief.id}`);
  lines.push(`Title: ${brief.title}`);
  lines.push(`URL: ${brief.url}`);
  lines.push(`Classification: ${brief.classification}`);
  lines.push(`Cached snapshot: ${brief.syncedAt || 'sync time unknown'} (not live)`);
  if (brief.reasons.length > 0) {
    lines.push(`Reasons: ${brief.reasons.join('; ')}`);
  }
  lines.push('');

  lines.push('## Workspace & Branches');
  if (brief.headOid) lines.push(`Synced Head Commit: ${brief.headOid}`);
  lines.push(`Local Path: ${brief.localPath || '(not found locally)'}`);
  lines.push(`Head Repository: ${brief.branches.headRepo || 'unknown'}`);
  lines.push(`Head Branch: ${brief.branches.head || 'unknown'}`);
  lines.push(`Head OID: ${brief.branches.headOid || 'unknown'}`);
  lines.push(`Base Branch: ${brief.branches.base || 'unknown'}`);
  if (brief.localPath) {
    const { local, checkoutMatch, localHeadOid, headOid } = brief.branches;
    let matchNote = '';
    if (checkoutMatch === 'exact-head') matchNote = ' (matched PR commit at scan time)';
    else if (localHeadOid && headOid && localHeadOid !== headOid) matchNote = ' (local HEAD was a different commit)';
    lines.push(`Local Branch: ${local || 'detached or unknown'}`);
    lines.push(`Local HEAD OID: ${localHeadOid || 'unknown'}`);
    lines.push(`Checkout Match: ${checkoutMatch}${matchNote}`);
  }
  lines.push('');

  lines.push('## Merge & Review State');
  lines.push(
    `Mergeable: ${brief.mergeState.mergeable} (state: ${brief.mergeState.mergeStateStatus})`
  );
  lines.push(`Review Decision: ${brief.reviewDecision || 'none or unknown'}`);
  lines.push('');

  lines.push(`## Failing Checks (${brief.failingChecks.length})${brief.checksComplete ? '' : ' [partial]'}`);
  if (brief.failingChecks.length === 0) {
    lines.push(brief.checksComplete ? 'None' : 'None observed (check evidence incomplete)');
  } else {
    for (const check of brief.failingChecks) {
      const detail = check.url ? ` (${check.url})` : '';
      lines.push(`- ${check.name}: ${check.conclusion || check.status}${detail}`);
    }
  }
  if (brief.pendingChecks?.length > 0) {
    lines.push(`Pending Checks: ${brief.pendingChecks.map((check) => check.name).join(', ')}`);
  }
  lines.push('');

  if (brief.headOid) {
    lines.push('## Lab Test Receipts for the Synced Head');
    const receipts = brief.labReceipts || [];
    if (!receipts.length) lines.push('No imported runs for this synced head.');
    for (const receipt of receipts) {
      const latest = receipt.latestForScope ? ' (latest in scope)' : '';
      const failure = receipt.failureStage ? `, ${receipt.failureStage.toLowerCase()}` : '';
      const counts = Object.entries(receipt.counts).filter(([, value]) => value !== null)
        .map(([kind, value]) => `${value} ${kind}`);
      const summary = [`build ${receipt.buildStatus}${failure}`, `tests ${receipt.testStatus}`, ...counts];
      const scope = [receipt.scope.profile, receipt.scope.runner, ...receipt.scope.namedFiles].filter(Boolean);
      lines.push(
        `- ${receipt.requestId} [${scope.join(', ')}]${latest}, ${summary.join(', ')} at ${receipt.finishedAt} (${receipt.buildUrl})`
      );
    }
    lines.push('');
  }

  lines.push(`## Unresolved Review Threads (${brief.unresolvedThreads.length})${brief.reviewThreadsComplete ? '' : ' [partial]'}`);
  if (brief.unresolvedThreads.length === 0) {
    lines.push(brief.reviewThreadsComplete ? 'None' : 'None observed (review thread evidence incomplete)');
  } else {
    brief.unresolvedThreads.forEach((thread, idx) => {
      const loc = thread.path
        ? `${thread.path}${thread.line ? `:${thread.line}` : ''}`
        : 'general';
      const outdated = thread.isOutdated ? ' [outdated]' : '';
      const partial = thread.commentsComplete !== true ? ' [comment completeness unknown]' : '';
      lines.push(`${idx + 1}. ${loc}${outdated}${partial}`);
      for (const c of thread.comments || []) {
        const body = String(c.body || '').replace(/\r?\n/g, ' ');
        lines.push(`   - @${c.author}: ${body}`);
      }
    });
  }
  lines.push('');

  lines.push('## Suggested Next Steps');
  brief.suggestedActions.forEach((step, idx) => {
    lines.push(`${idx + 1}. ${step}`);
  });

  return lines.join('\n');
}
