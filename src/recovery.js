import { createHash } from 'node:crypto';
import { simulateRecovery } from './recovery-git.js';
import { compare, readRecoverySnapshot, RecoveryError } from './recovery-input.js';

const TIER = {
  RECOVERABLE_CONFLICT: 1, REWORK: 1, OVERLAP_UNCERTAIN: 2, NEEDS_EVIDENCE: 3,
  SIMULATION_FAILED: 3, CLEAN: 4, CLOSED: 5, DECLINED: 5, LANDED: 5, SUPERSEDED: 5, NO_CHANGES: 5,
};
const RESPONSE = { REQUESTED_UPDATE: 1, ACKNOWLEDGED: 2, NONE: 3, DECLINED: 4 };
const REVIEW = { CHANGES_REQUESTED: 1, APPROVED: 2, REVIEW_REQUIRED: 3, NONE: 4, UNKNOWN: 5 };
const ORDER = ['tier', 'response', 'review', 'latestResponse.at desc', 'updatedAt desc', 'repo', 'number'];

function rank(a, b) {
  return a.priority.tier - b.priority.tier ||
    a.priority.response - b.priority.response || a.priority.review - b.priority.review ||
    compare(b.evidence.latestResponse?.at ?? '', a.evidence.latestResponse?.at ?? '') ||
    compare(b.evidence.updatedAt, a.evidence.updatedAt) || compare(a.repo, b.repo) || a.number - b.number;
}

function classify(pr, evidence, simulation) {
  if (simulation?.error) return ['SIMULATION_FAILED', simulation.error.message];
  if (pr.state === 'MERGED') return ['LANDED', 'The snapshot records a merged PR.'];
  if (pr.baseOid === pr.headOid || simulation?.outcome === 'LANDED') {
    return ['LANDED', 'The pinned base contains the head commit.'];
  }
  if (simulation?.outcome === 'SUPERSEDED') {
    return ['SUPERSEDED', 'The clean simulated result equals the base tree. No net change remains.'];
  }
  if (pr.supersededBy) {
    return ['SUPERSEDED', 'The snapshot names replacement commit ' + pr.supersededBy + '. Confirm the replacement before closing.'];
  }
  if (pr.state === 'CLOSED') return ['CLOSED', 'The snapshot records a closed PR without a merge.'];
  if (pr.latestResponse?.kind === 'DECLINED') return ['DECLINED', 'The latest maintainer response declined this work.'];
  if (!evidence.changedFiles) return ['NEEDS_EVIDENCE', 'Supply changedFiles or simulate the pinned commits.'];
  if (!evidence.changedFiles.length) return ['NO_CHANGES', 'The head has no net file changes from the common ancestor.'];
  if (simulation?.outcome === 'CONFLICT') {
    return ['RECOVERABLE_CONFLICT', 'Local ' + simulation.mode + ' stopped on the listed paths. Review the remaining intent.'];
  }
  if (!simulation && (pr.mergeable === 'CONFLICTING' || pr.conflictFiles?.length)) {
    return ['RECOVERABLE_CONFLICT', 'The snapshot reports a conflict. Confirm it with a pinned local simulation.'];
  }
  if (evidence.overlapFiles?.length) {
    return ['OVERLAP_UNCERTAIN', 'Upstream touched the same paths. Compare intent before deciding whether a repair is useful.'];
  }
  if (!evidence.upstreamFiles || (!simulation && pr.mergeable === 'UNKNOWN')) {
    return ['NEEDS_EVIDENCE', 'Supply upstreamFiles and mergeable or simulate the pinned commits.'];
  }
  if (pr.reviewDecision === 'CHANGES_REQUESTED' || pr.latestResponse?.kind === 'REQUESTED_UPDATE') {
    return ['REWORK', 'A reviewer or maintainer requested changes. Confirm the outstanding request.'];
  }
  return ['CLEAN', 'No conflict or overlap observed. CI, approval and merge readiness remain unverified.'];
}

function verificationPlan(profile, affected, resultFiles) {
  const paths = [...new Set(resultFiles ? affected.concat(resultFiles) : affected)].sort(compare);
  const fallbackAction = 'If scope expands or a check fails, review the failure and run the approved full suite.';
  if (!resultFiles) {
    const full = profile?.fallback ?? null;
    return {
      selection: full ? 'FULL' : 'MANUAL', paths, pathsComplete: false, primary: full, fallback: full, fallbackAction,
      reason: 'A simulation conflict leaves the final paths unknown. Upstream renames can change destinations. ' +
        (full ? 'Use the full suite.' : 'Identify the full suite before approval.'),
    };
  }
  if (!profile) {
    return {
      selection: 'MANUAL', paths, primary: null, fallback: null, fallbackAction,
      reason: 'Identify the smallest relevant suite and full fallback in the repository test guide before approval.',
    };
  }
  // Compare declared scope, never guessed costs, test counts or execution times.
  const covering = profile.suites.filter((suite) => {
    const covers = new Set(suite.covers);
    return paths.every((file) => covers.has(file));
  }).sort((a, b) => a.covers.length - b.covers.length || compare(a.id, b.id));
  const selected = covering[0];
  return {
    selection: selected ? 'TARGETED' : 'FULL', paths, primary: selected ?? profile.fallback,
    fallback: profile.fallback, fallbackAction,
    reason: selected ? 'Smallest declared suite covering all affected paths.' :
      'No single targeted suite covers all affected paths. Start with the full suite.',
  };
}

function repairJob(pr, status, evidence, simulation, profile) {
  if (status !== 'RECOVERABLE_CONFLICT' && status !== 'REWORK') return null;
  const strategy = simulation?.mode ?? 'merge';
  const key = [pr.id, pr.baseOid, pr.headOid, strategy];
  const suffix = createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 24);
  const id = 'pr-' + pr.number + '-' + suffix;
  const paths = [...evidence.changedFiles, ...(evidence.conflictFiles ?? [])];
  return {
    id, state: 'AWAITING_APPROVAL', pr: pr.id, baseOid: pr.baseOid, headOid: pr.headOid, strategy,
    status, changedFiles: evidence.changedFiles, conflictFiles: evidence.conflictFiles,
    workspace: 'prpulse-' + id, branch: 'recovery/' + id,
    isolation: 'Create a fresh isolated clone under an approved root. Reserve both names exclusively. Stop on any collision.',
    steps: [
      'Confirm repository identity, current base and head, maintainer intent and scope. Refresh the snapshot if either pin moved.',
      'Start the new branch at the pinned head. Simulate against the pinned base before editing.',
      status === 'REWORK' ? 'Address only the confirmed review request.' :
        'Compare both sides and resolve only the remaining change. Stop if the intended fix is already present.',
      'Recheck affected paths, run approved verification and record the resulting commit, scope and outcomes.',
    ],
    approvals: [
      'Human approval is required before creating a workspace or branch, editing, or running any suggested command.',
      'Push, publication, PR changes, closure and integration require separate approval.',
    ],
    verification: verificationPlan(profile, paths, simulation ? simulation.resultFiles : []),
  };
}

// A single assessment has no ranking, simulation side effects or job plan.
export function assessRecovery(pr, simulation) {
  // An unsuccessful simulation has no paths. Never fall back to snapshot
  // claims about a clean merge, conflicts or changed files in that case.
  const { changedFiles = null, upstreamFiles = null, conflictFiles = null, ...details } = simulation ?? pr;
  const upstream = new Set(upstreamFiles);
  const overlapFiles = changedFiles && upstreamFiles ? changedFiles.filter((file) => upstream.has(file)) : null;
  const evidence = {
    source: simulation ? simulation.error ? 'UNAVAILABLE' : 'LOCAL_GIT' : 'SNAPSHOT',
    state: pr.state, reportedMergeable: pr.mergeable, supersededBy: pr.supersededBy,
    latestResponse: pr.latestResponse, reviewDecision: pr.reviewDecision, updatedAt: pr.updatedAt,
    changedFiles, upstreamFiles, overlapFiles, conflictFiles,
  };
  const [status, reason] = classify(pr, evidence, simulation);
  return { status, reason, evidence, simulation: simulation ? details : null };
}

function queueItem(pr, simulation, profile) {
  const assessment = assessRecovery(pr, simulation);
  const { status, evidence } = assessment;
  const priority = {
    tier: TIER[status], response: RESPONSE[pr.latestResponse?.kind ?? 'NONE'], review: REVIEW[pr.reviewDecision],
  };
  const job = repairJob(pr, status, evidence, simulation, profile);
  return {
    id: pr.id, repo: pr.repo, number: pr.number, baseOid: pr.baseOid, headOid: pr.headOid,
    priority, ...assessment, job,
  };
}

export function readRecovery({ input, demo, repo, simulate }) {
  if ((input !== undefined) === Boolean(demo) || (repo !== undefined) !== (simulate !== undefined) ||
      (demo && simulate !== undefined) || (simulate !== undefined && (!repo || !['merge', 'rebase'].includes(simulate)))) {
    throw new RecoveryError('USAGE', 'Use recovery --demo or recovery --input <file> [--simulate merge|rebase --repo <dir>] [--json].');
  }
  const { asOf, prs, verification } = readRecoverySnapshot(input);
  const results = simulate ? simulateRecovery(prs, repo, simulate) : new Map();
  const queue = prs.map((pr) => queueItem(pr, results.get(pr.id), verification.get(pr.repo)))
    .sort(rank).map((item, i) => ({ rank: i + 1, ...item }));
  return {
    schemaVersion: 1, asOf, mode: simulate ?? 'snapshot', order: ORDER,
    failedSimulations: queue.filter((item) => item.simulation?.error).length, queue,
  };
}

function pathList(paths) {
  return paths === null ? 'unknown' : paths.length ? paths.map((p) => JSON.stringify(p)).join(', ') : 'none';
}

function displayTime(utc) {
  return utc.replace(/\.0+Z$/, 'Z');
}

export function formatRecovery(report) {
  const lines = [
    'PRPulse Recovery Manager | ' + displayTime(report.asOf) + ' | ' + report.mode + ' | ' + report.queue.length + ' PR(s)',
    'Offline, planning only. Lower tier, response and review values come first, then newest response and activity, then PR ID.',
  ];
  for (const item of report.queue) {
    const { priority, evidence, job, simulation } = item;
    const { latestResponse: response } = evidence;
    lines.push('', item.rank + '. ' + item.id + '  ' + item.status + '  (' + evidence.source + ')',
      '   ' + item.reason, '   Base ' + item.baseOid + '  Head ' + item.headOid,
      '   Tier ' + priority.tier + ' | Maintainer ' + (response ? '@' + response.author + ' ' + response.kind + ' ' + displayTime(response.at) : 'none recorded') +
        ' (' + priority.response + ') | Review ' + evidence.reviewDecision + ' (' + priority.review + ')',
      '   Last activity ' + displayTime(evidence.updatedAt) + ' | Snapshot ' + evidence.state + ' ' + evidence.reportedMergeable,
      '   Changed ' + pathList(evidence.changedFiles) + ' | Upstream ' + pathList(evidence.upstreamFiles),
      '   Overlap ' + pathList(evidence.overlapFiles) + ' | Conflicts ' + pathList(evidence.conflictFiles));
    if (simulation?.error) lines.push('   Error ' + simulation.error.code);
    else if (simulation) {
      lines.push('   ' + simulation.mode + ' ' + simulation.outcome + ' | Common ancestor ' + simulation.mergeBaseOid +
        ' | Result changes ' + pathList(simulation.resultFiles));
      const replay = simulation.replay;
      if (replay) lines.push('   Replay ' + replay.applied + ' applied, ' + replay.empty + ' empty of ' +
        replay.total + (replay.stoppedAt ? ', stopped at ' + replay.stoppedAt : ''));
    }
    if (job) {
      const v = job.verification;
      lines.push('   ' + job.state + ' | ' + job.strategy + ' | ' + job.workspace + ' | ' + job.branch,
        '   ' + job.isolation, ...job.steps.map((step) => '   * ' + step), '   Verification ' + v.selection + '. ' + v.reason);
      if (v.primary) lines.push('   Suggested argv (' + v.primary.id + ') ' + JSON.stringify(v.primary.command));
      if (v.selection === 'TARGETED') lines.push('   Full fallback (' + v.fallback.id + ') ' + JSON.stringify(v.fallback.command));
      lines.push('   ' + v.fallbackAction, ...job.approvals.map((line) => '   ' + line));
    }
  }
  return lines.join('\n');
}
