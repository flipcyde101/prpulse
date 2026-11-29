import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const REPO_NAME = /^[^/\s]+\/[^/\s]+$/;
const FULL_OID = /^[a-f0-9]{40}$/i;

const PR_DETAILS_QUERY = `
query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      number
      title
      url
      state
      isDraft
      updatedAt
      headRefName
      headRefOid
      headRepository {
        nameWithOwner
      }
      baseRefName
      mergeable
      mergeStateStatus
      reviewDecision
      author {
        login
      }
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              contexts(first: 100) {
                pageInfo {
                  hasNextPage
                }
                nodes {
                  __typename
                  ... on CheckRun {
                    name
                    status
                    conclusion
                    detailsUrl
                  }
                  ... on StatusContext {
                    context
                    state
                    targetUrl
                  }
                }
              }
            }
          }
        }
      }
      reviewThreads(first: 50) {
        pageInfo {
          hasNextPage
        }
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          originalLine
          comments(first: 10) {
            pageInfo {
              hasNextPage
            }
            nodes {
              author {
                login
              }
              body
              createdAt
            }
          }
        }
      }
    }
  }
}
`.trim();

/**
 * Default gh CLI runner.
 */
export async function defaultExecGh(args) {
  try {
    const { stdout } = await execFileAsync('gh', args, {
      windowsHide: true,
      timeout: 30_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    return stdout;
  } catch (err) {
    const stderr = err.stderr ? String(err.stderr).trim() : '';
    const detail = stderr || err.message;
    throw new Error(`gh ${args.slice(0, 3).join(' ')} failed: ${detail}`);
  }
}

/**
 * List open PRs for the given author via `gh search prs`.
 */
export async function fetchOpenPrs({
  author = '@me',
  limit = 100,
  execGh = defaultExecGh,
} = {}) {
  const args = [
    'search',
    'prs',
    '--author',
    author,
    '--state',
    'open',
    '--limit',
    String(limit),
    '--json',
    'number,repository,title,url,isDraft,updatedAt,author',
  ];

  const stdout = await execGh(args);
  const items = JSON.parse(stdout);
  if (!Array.isArray(items)) throw new Error('Expected a GitHub PR search result array.');
  return items.map((item) => {
    const repo = item?.repository?.nameWithOwner || item?.repository?.name;
    if (!REPO_NAME.test(repo) || !Number.isInteger(item.number) || item.number < 1) {
      throw new Error('GitHub PR search result is missing a repository or PR number.');
    }
    return {
      repo,
      number: item.number,
      title: item.title || '',
      url: item.url || '',
      isDraft: Boolean(item.isDraft),
      updatedAt: item.updatedAt || null,
      author: item.author?.login || (typeof item.author === 'string' ? item.author : null),
    };
  });
}

/**
 * Fetch detailed PR metadata, check rollup, and review threads via GitHub GraphQL.
 */
export async function fetchPrDetails(
  repoWithOwner,
  number,
  { execGh = defaultExecGh } = {}
) {
  const [owner, repo] = String(repoWithOwner).split('/');
  if (!owner || !repo) {
    throw new Error(`Invalid repository name "${repoWithOwner}", expected owner/repo.`);
  }

  const args = [
    'api',
    'graphql',
    '-f',
    `query=${PR_DETAILS_QUERY}`,
    '-F',
    `owner=${owner}`,
    '-F',
    `repo=${repo}`,
    '-F',
    `number=${number}`,
  ];

  const stdout = await execGh(args);
  const payload = JSON.parse(stdout);
  const pr = payload?.data?.repository?.pullRequest;
  if (!pr || pr.number !== Number(number)) {
    throw new Error(`Pull request ${repoWithOwner}#${number} not found in GraphQL response.`);
  }

  const sourceRepo = pr.headRepository?.nameWithOwner;
  const headRepo = typeof sourceRepo === 'string' && REPO_NAME.test(sourceRepo) ? sourceRepo : null;
  const headOid = typeof pr.headRefOid === 'string' && FULL_OID.test(pr.headRefOid)
    ? pr.headRefOid.toLowerCase() : null;
  const lastCommit = pr.commits?.nodes?.[0]?.commit;
  const commitOid = typeof lastCommit?.oid === 'string' ? lastCommit.oid.toLowerCase() : null;
  const checksMatchHead = headOid !== null && commitOid === headOid;
  const contexts = checksMatchHead ? lastCommit.statusCheckRollup?.contexts : null;
  const noChecksReported = checksMatchHead && lastCommit.statusCheckRollup === null;
  const hasGraphqlErrors = Boolean(payload.errors?.length);
  const checksComplete = !hasGraphqlErrors && (
    noChecksReported || (Array.isArray(contexts?.nodes) && contexts.pageInfo?.hasNextPage === false)
  );
  const reviewThreadsComplete = !hasGraphqlErrors && Array.isArray(pr.reviewThreads?.nodes) &&
    pr.reviewThreads.pageInfo?.hasNextPage === false;
  const evidenceIssues = [];
  if (hasGraphqlErrors) evidenceIssues.push('GitHub returned GraphQL errors with PR data');
  if (pr.state !== 'OPEN') evidenceIssues.push(`PR state is ${pr.state || 'unknown'}`);
  if (!headRepo || !headOid || !pr.headRefName) evidenceIssues.push('PR head identity is incomplete');
  if (typeof pr.isDraft !== 'boolean' || !pr.mergeable || !pr.mergeStateStatus || pr.reviewDecision === undefined) {
    evidenceIssues.push('GitHub did not return all merge and review fields');
  }
  if (headOid && commitOid && !checksMatchHead) {
    evidenceIssues.push('Check rollup commit does not match the PR head; ignoring those checks');
  }
  if (contexts?.pageInfo?.hasNextPage === true) evidenceIssues.push('More checks were not fetched');
  if (pr.reviewThreads?.pageInfo?.hasNextPage === true) evidenceIssues.push('More review threads were not fetched');

  return {
    repo: repoWithOwner,
    state: pr.state || null,
    number: pr.number,
    title: pr.title || '',
    url: pr.url || '',
    author: pr.author?.login || null,
    headRef: pr.headRefName || null,
    headRepo,
    headOid,
    baseRef: pr.baseRefName || null,
    isDraft: typeof pr.isDraft === 'boolean' ? pr.isDraft : null,
    mergeable: pr.mergeable || 'UNKNOWN',
    mergeStateStatus: pr.mergeStateStatus || 'UNKNOWN',
    reviewDecision: pr.reviewDecision,
    statusCheckRollup: Array.isArray(contexts?.nodes) ? contexts.nodes : [],
    reviewThreads: Array.isArray(pr.reviewThreads?.nodes) ? pr.reviewThreads.nodes : [],
    checksComplete,
    reviewThreadsComplete,
    evidenceIssues,
    updatedAt: pr.updatedAt || null,
  };
}
