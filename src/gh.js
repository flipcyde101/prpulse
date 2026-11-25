import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { normalizeCommit } from './lab-receipts.js';

const execFileAsync = promisify(execFile);

const PR_DETAILS_QUERY = `
query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      number
      title
      url
      isDraft
      updatedAt
      headRefName
      headRefOid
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
            statusCheckRollup {
              contexts(first: 100) {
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
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          originalLine
          comments(first: 10) {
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
  const items = JSON.parse(stdout || '[]');
  return items.map((item) => ({
    repo: item.repository?.nameWithOwner || item.repository?.name || '',
    number: item.number,
    title: item.title || '',
    url: item.url || '',
    isDraft: Boolean(item.isDraft),
    updatedAt: item.updatedAt || null,
    author: item.author?.login || (typeof item.author === 'string' ? item.author : null),
  }));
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
  const payload = JSON.parse(stdout || '{}');
  const pr = payload?.data?.repository?.pullRequest;
  if (!pr) {
    throw new Error(`Pull request ${repoWithOwner}#${number} not found in GraphQL response.`);
  }

  const lastCommit = pr.commits?.nodes?.[0]?.commit;
  const statusCheckRollup = lastCommit?.statusCheckRollup?.contexts?.nodes || [];
  const reviewThreads = pr.reviewThreads?.nodes || [];

  return {
    repo: repoWithOwner,
    number: pr.number,
    title: pr.title || '',
    url: pr.url || '',
    author: pr.author?.login || null,
    headRef: pr.headRefName || null,
    headOid: normalizeCommit(pr.headRefOid),
    baseRef: pr.baseRefName || null,
    isDraft: Boolean(pr.isDraft),
    mergeable: pr.mergeable || 'UNKNOWN',
    mergeStateStatus: pr.mergeStateStatus || 'UNKNOWN',
    reviewDecision: pr.reviewDecision || null,
    statusCheckRollup,
    reviewThreads,
    updatedAt: pr.updatedAt || null,
  };
}
