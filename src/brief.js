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

  const suggestedActions = [];
  if (pr.localPath) {
    suggestedActions.push(`Open local repository at ${pr.localPath}`);
  } else {
    suggestedActions.push(`Clone ${pr.repo} locally (no local checkout matched)`);
  }

  if (pr.headRef && !branchMatches) {
    suggestedActions.push(`Switch to PR branch: git checkout ${pr.headRef}`);
  }

  if (hasConflict) {
    const base = pr.baseRef || 'main';
    suggestedActions.push(
      `Resolve merge conflicts against ${base}: git fetch origin ${base} && git rebase origin/${base}`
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
    suggestedActions.push(`Fix failing CI check(s): ${names}`);
  }

  if (pr.classification === CLASSIFICATIONS.READY) {
    suggestedActions.push('PR is ready to merge');
  } else if (pr.classification === CLASSIFICATIONS.WAITING && suggestedActions.length <= 1) {
    suggestedActions.push('No local blocker detected; waiting on external checks or review');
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
    unresolvedThreads: pr.unresolvedThreads || [],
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
  if (brief.reasons.length > 0) {
    lines.push(`Reasons: ${brief.reasons.join('; ')}`);
  }
  lines.push('');

  lines.push('## Workspace & Branches');
  if (brief.headOid) lines.push('Synced Head Commit: ' + brief.headOid);
  lines.push(`Local Path: ${brief.localPath || '(not found locally)'}`);
  lines.push(`Head Branch: ${brief.branches.head || 'unknown'}`);
  lines.push(`Base Branch: ${brief.branches.base || 'unknown'}`);
  if (brief.localPath) {
    const matchNote = brief.branches.branchMatches ? 'matches head' : 'differs from head';
    lines.push(`Local Branch: ${brief.branches.local || 'unknown'} (${matchNote})`);
  }
  lines.push('');

  lines.push('## Merge & Review State');
  lines.push(
    `Mergeable: ${brief.mergeState.mergeable} (state: ${brief.mergeState.mergeStateStatus})`
  );
  lines.push(`Review Decision: ${brief.reviewDecision || 'NONE'}`);
  lines.push('');

  lines.push(`## Failing Checks (${brief.failingChecks.length})`);
  if (brief.failingChecks.length === 0) {
    lines.push('None');
  } else {
    for (const check of brief.failingChecks) {
      const detail = check.url ? ` (${check.url})` : '';
      lines.push(`- ${check.name}: ${check.conclusion || check.status}${detail}`);
    }
  }
  lines.push('');

  if (brief.headOid) {
    lines.push('## Lab Test Receipts for the Synced Head');
    const receipts = brief.labReceipts || [];
    if (!receipts.length) lines.push('No imported runs for this synced head.');
    for (const receipt of receipts) {
      const latest = receipt.latestForScope ? ' (latest in scope)' : '';
      const failure = receipt.failureStage ? ', ' + receipt.failureStage.toLowerCase() : '';
      const counts = Object.entries(receipt.counts).filter(([, value]) => value !== null)
        .map(([kind, value]) => value + ' ' + kind);
      const summary = ['build ' + receipt.buildStatus + failure, 'tests ' + receipt.testStatus, ...counts];
      const scope = [receipt.scope.profile, receipt.scope.runner, ...receipt.scope.namedFiles].filter(Boolean);
      lines.push('- ' + receipt.requestId + ' [' + scope.join(', ') + ']' + latest + ', ' +
        summary.join(', ') + ' at ' + receipt.finishedAt + ' (' + receipt.buildUrl + ')');
    }
    lines.push('');
  }

  lines.push(`## Unresolved Review Threads (${brief.unresolvedThreads.length})`);
  if (brief.unresolvedThreads.length === 0) {
    lines.push('None');
  } else {
    brief.unresolvedThreads.forEach((thread, idx) => {
      const loc = thread.path
        ? `${thread.path}${thread.line ? `:${thread.line}` : ''}`
        : 'general';
      const outdated = thread.isOutdated ? ' [outdated]' : '';
      lines.push(`${idx + 1}. ${loc}${outdated}`);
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
