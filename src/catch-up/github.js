import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { RecoveryError } from '../recovery-input.js';

const MAX_BYTES = 1024 * 1024;
const execFileAsync = promisify(execFile);

// The queue reader fetches review bodies. Here only times, counts, states and identities matter.
const QUERY = `query CatchUp($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    nameWithOwner
    pullRequest(number: $number) {
      number state updatedAt headRefOid baseRefOid isDraft mergeable mergeStateStatus reviewDecision
      commits(last: 1) { nodes { commit { oid statusCheckRollup { state } } } }
      reviewThreads(first: 50) { pageInfo { hasNextPage } nodes { isResolved isOutdated } }
      closingIssuesReferences(first: 10) {
        pageInfo { hasNextPage }
        nodes {
          repository { nameWithOwner }
          number state updatedAt
          comments(last: 1) { nodes { createdAt } }
        }
      }
    }
  }
}`;

async function runGh(args) {
  const { stdout } = await execFileAsync('gh', args, {
    windowsHide: true, shell: false, timeout: 15_000, maxBuffer: MAX_BYTES,
    env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
  });
  return stdout;
}

export async function queryGitHub({ owner, repo, number }, execGh = runGh) {
  try {
    // Only the GraphQL Int uses gh's typed field conversion.
    return await execGh(['api', 'graphql', '--hostname', 'github.com', '-f', 'query=' + QUERY,
      '-f', 'owner=' + owner, '-f', 'repo=' + repo, '-F', 'number=' + number]);
  } catch {
    throw new RecoveryError('GITHUB_READ', 'Check gh sign-in, PR access and connectivity, then retry.');
  }
}

function completePage(connection, limit) {
  if (!Array.isArray(connection?.nodes) || connection.nodes.length > limit ||
      connection.pageInfo?.hasNextPage !== false) return undefined;
  return connection.nodes;
}

function linkedIssues(connection) {
  const issues = completePage(connection, 10);
  if (!issues) return undefined;
  return issues.map((issue) => {
    const repo = issue?.repository?.nameWithOwner;
    const comments = issue?.comments?.nodes;
    if (typeof repo !== 'string' || !Number.isInteger(issue.number) ||
        !Array.isArray(comments) || comments.length > 1 || (comments.length && !comments[0]?.createdAt)) {
      throw new Error('Incomplete issue metadata.');
    }
    return {
      id: repo + '#' + issue.number, state: issue.state, updatedAt: issue.updatedAt,
      commentAt: comments[0]?.createdAt,
    };
  });
}

// Project only requested fields into the same strict contract used by offline evidence.
export function githubSnapshot(target, stdout) {
  if (typeof stdout !== 'string' || Buffer.byteLength(stdout) > MAX_BYTES) throw new Error('Invalid response size.');
  const payload = JSON.parse(stdout);
  const repository = payload?.data?.repository;
  const pr = repository?.pullRequest;
  if ((payload.errors !== undefined && (!Array.isArray(payload.errors) || payload.errors.length)) ||
      typeof repository?.nameWithOwner !== 'string' || pr?.number !== target.number ||
      repository.nameWithOwner.toLowerCase() + '#' + pr.number !== target.id) {
    throw new Error('Unconfirmed PR identity or incomplete response.');
  }
  const commits = pr.commits?.nodes;
  const head = Array.isArray(commits) && commits.length === 1 ? commits[0]?.commit : undefined;
  const threads = completePage(pr.reviewThreads, 50);
  // A thread on an obsolete diff needs human review before counting it as current work.
  const counted = threads?.every((thread) => thread?.isResolved === true ||
    (thread?.isResolved === false && thread.isOutdated === false));
  return {
    schemaVersion: 1, asOf: new Date().toISOString(),
    prs: [{
      repo: target.owner + '/' + target.repo, number: pr.number, state: pr.state, updatedAt: pr.updatedAt,
      headOid: pr.headRefOid, baseOid: pr.baseRefOid, mergeable: pr.mergeable,
      reviewDecision: pr.reviewDecision === null ? 'NONE' : pr.reviewDecision,
    }],
    isDraft: pr.isDraft, mergeStateStatus: pr.mergeStateStatus,
    ci: head?.statusCheckRollup === undefined ? undefined : {
      headOid: head.oid, state: head.statusCheckRollup === null ? 'NONE' : head.statusCheckRollup.state,
    },
    unresolvedThreads: counted ? threads.filter((thread) => !thread.isResolved).length : undefined,
    issues: linkedIssues(pr.closingIssuesReferences),
  };
}
