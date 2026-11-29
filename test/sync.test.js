import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { listPrs, openDatabase } from '../src/db.js';
import { formatPrTable, formatSyncSummary } from '../src/format.js';
import { syncPrs } from '../src/sync.js';

const tempDirs = [];
const headOid = 'a'.repeat(40);
const noMorePages = { hasNextPage: false };

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function createMockGh(prs) {
  return async (args) => {
    if (args[0] === 'search' && args[1] === 'prs') {
      return JSON.stringify(
        prs.map((pr) => ({
          number: pr.number,
          repository: { nameWithOwner: pr.repo },
          title: pr.title,
          url: pr.url,
          isDraft: Boolean(pr.isDraft),
          updatedAt: pr.updatedAt || '2026-11-22T00:00:00Z',
          author: { login: pr.author || 'octocat' },
        }))
      );
    }

    if (args[0] === 'api' && args[1] === 'graphql') {
      const ownerArg = args.find((a) => a.startsWith('owner='));
      const repoArg = args.find((a) => a.startsWith('repo='));
      const numArg = args.find((a) => a.startsWith('number='));
      const owner = ownerArg.slice('owner='.length);
      const repo = repoArg.slice('repo='.length);
      const number = Number.parseInt(numArg.slice('number='.length), 10);

      const found = prs.find(
        (p) => p.repo.toLowerCase() === `${owner}/${repo}`.toLowerCase() && p.number === number
      );

      return JSON.stringify({
        data: {
          repository: {
            pullRequest: found
              ? {
                  number: found.number,
                  title: found.title,
                  url: found.url,
                  state: found.state || 'OPEN',
                  isDraft: Boolean(found.isDraft),
                  updatedAt: found.updatedAt || '2026-11-22T00:00:00Z',
                  headRefName: found.headRefName,
                  headRepository: { nameWithOwner: found.headRepo || found.repo },
                  headRefOid: found.headOid || headOid,
                  baseRefName: found.baseRefName || 'main',
                  mergeable: found.mergeable || 'MERGEABLE',
                  mergeStateStatus: found.mergeStateStatus || 'CLEAN',
                  reviewDecision: found.reviewDecision || null,
                  author: { login: found.author || 'octocat' },
                  commits: {
                    nodes: [
                      {
                        commit: {
                          oid: found.headOid || headOid,
                          statusCheckRollup: {
                            contexts: {
                              nodes: found.checks || [],
                              pageInfo: { hasNextPage: found.moreChecks === true },
                            },
                          },
                        },
                      },
                    ],
                  },
                  reviewThreads: found.missingThreads ? null : {
                    nodes: found.reviewThreads || [],
                    pageInfo: noMorePages,
                  },
                }
              : null,
          },
        },
      });
    }

    throw new Error(`Unexpected gh args: ${args.join(' ')}`);
  };
}

describe('syncPrs', () => {
  it('syncs PRs via mocked gh, maps local checkouts, classifies, and persists to SQLite', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prpulse-sync-'));
    tempDirs.push(root);
    const projectsDir = path.join(root, 'projects');
    const appDir = path.join(projectsDir, 'app');
    await fs.mkdir(path.join(appDir, '.git'), { recursive: true });
    const dbPath = path.join(root, 'prpulse.db');

    const mockPrs = [
      {
        repo: 'acme/app',
        number: 101,
        title: 'Rework auth',
        url: 'https://github.com/acme/app/pull/101',
        headRefName: 'feat/auth',
        headRepo: 'fork/app',
        reviewDecision: 'CHANGES_REQUESTED',
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'BLOCKED',
        reviewThreads: [
          {
            id: 'rt1',
            isResolved: false,
            isOutdated: false,
            path: 'src/auth.js',
            line: 14,
            comments: {
              nodes: [{ author: { login: 'reviewer' }, body: 'Validate token expiry' }],
            },
          },
        ],
      },
      {
        repo: 'acme/app',
        number: 102,
        title: 'Fix conflict',
        url: 'https://github.com/acme/app/pull/102',
        headRefName: 'fix/conflict',
        mergeable: 'CONFLICTING',
        mergeStateStatus: 'DIRTY',
      },
      {
        repo: 'acme/remote-only',
        number: 5,
        title: 'Broken CI',
        url: 'https://github.com/acme/remote-only/pull/5',
        headRefName: 'fix/ci',
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'UNSTABLE',
        checks: [
          {
            __typename: 'CheckRun',
            name: 'test',
            status: 'COMPLETED',
            conclusion: 'FAILURE',
            detailsUrl: 'https://github.com/acme/remote-only/runs/5',
          },
        ],
      },
    ];

    const execGit = async (args) => {
      if (args[0] === 'remote') {
        return 'origin\tgit@github.com:fork/app.git (fetch)\n';
      }
      if (args[0] === 'rev-parse' && args[1] === '--verify') return `${headOid}\n`;
      if (args[0] === 'rev-parse') return 'feat/auth\n';
      if (args[0] === 'for-each-ref') return 'feat/auth\nfix/conflict\n';
      return '';
    };

    const result = await syncPrs({
      projectsDir,
      author: '@me',
      dbPath,
      execGh: createMockGh(mockPrs),
      execGit,
    });

    assert.equal(result.syncedCount, 3);
    assert.equal(result.checkoutsFound, 1);
    assert.equal(result.partialCount, 0);
    assert.doesNotMatch(formatSyncSummary(result), /Warning|Skipped/);
    assert.deepEqual(result.countsByClassification, {
      NEEDS_REWORK: 1,
      MERGE_CONFLICT: 1,
      CI_RED: 1,
    });

    const db = openDatabase(dbPath);
    try {
      const stored = listPrs(db);
      assert.equal(stored.length, 3);
      assert.equal(stored[0].id, 'acme/app#101');
      assert.equal(stored[0].localPath, appDir);
      assert.equal(stored[0].localBranch, 'feat/auth');
      assert.equal(stored[0].headRepo, 'fork/app');
      assert.equal(stored[0].headOid, headOid);
      assert.equal(stored[0].localHeadOid, headOid);
      assert.equal(stored[0].checkoutMatch, 'exact-head');
      assert.equal(stored[0].isDraft, false);
      assert.ok(formatPrTable(stored).includes(result.syncedAt));
      assert.equal(stored[2].id, 'acme/remote-only#5');
      assert.equal(stored[2].localPath, null);
    } finally {
      db.close();
    }
  });

  it('reports bounded search and partial details, and omits a PR already closed', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prpulse-sync-'));
    tempDirs.push(root);
    const dbPath = path.join(root, 'prpulse.db');
    const mockPrs = [
      { repo: 'acme/app', number: 1, headRefName: 'change', moreChecks: true,
        checks: [{ name: 'ci', status: 'QUEUED', conclusion: null }] },
      { repo: 'acme/app', number: 2, headRefName: 'closed', state: 'CLOSED' },
      { repo: 'acme/app', number: 3, headRefName: 'needs-review-data', missingThreads: true },
    ];
    const result = await syncPrs({ projectsDir: root, dbPath, limit: 3, execGh: createMockGh(mockPrs) });
    assert.equal(result.searchLimitReached, true);
    assert.equal(result.partialCount, 2);
    assert.equal(result.skippedClosedCount, 1);
    assert.equal(result.syncedCount, 2);
    assert.equal(result.prs[0].classification, 'WAITING');
    const summary = formatSyncSummary(result);
    assert.match(summary, /search limit/i);
    assert.match(summary, /incomplete evidence/i);
    assert.match(summary, /no longer open/i);
    const db = openDatabase(dbPath);
    try {
      const [stored, missingThreads] = listPrs(db);
      assert.equal(stored.checksComplete, false);
      assert.equal(stored.reviewThreadsComplete, true);
      assert.match(stored.evidenceIssues.join(' '), /More checks/);
      assert.equal(stored.syncedAt, result.syncedAt);
      assert.deepEqual(stored.pendingChecks.map((check) => check.name), ['ci']);
      assert.match(formatPrTable([stored]), /partial\/unknown/);
      assert.match(formatPrTable([missingThreads]), /partial\/unknown/);
    } finally {
      db.close();
    }
  });

  it('leaves the previous synthetic snapshot untouched when a detail request fails', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prpulse-sync-'));
    tempDirs.push(root);
    const dbPath = path.join(root, 'prpulse.db');
    const fixture = createMockGh([{ repo: 'acme/app', number: 1, headRefName: 'change' }]);
    const before = await syncPrs({ projectsDir: root, dbPath, execGh: fixture });
    const execGh = (args) => {
      if (args[0] === 'api') throw new Error('Synthetic transport failure');
      return fixture(args);
    };
    await assert.rejects(syncPrs({ projectsDir: root, dbPath, execGh }), /Synthetic transport failure/);
    const db = openDatabase(dbPath);
    try {
      assert.equal(db.prepare('SELECT count(*) AS count FROM sync_runs').get().count, 1);
      assert.equal(listPrs(db)[0].syncedAt, before.syncedAt);
      assert.equal(listPrs(db)[0].classification, 'READY');
    } finally {
      db.close();
    }
  });
});
