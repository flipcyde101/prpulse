import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { CLASSIFICATIONS } from '../src/classifier.js';
import { findPr, listPrs, openDatabase, replaceOpenPrs } from '../src/db.js';

const tempDirs = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('db', () => {
  it('stores, lists, filters, and resolves PRs by number, repo#num, and URL', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'prpulse-db-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'prpulse.db');

    const db = openDatabase(dbPath);
    try {
      replaceOpenPrs(
        db,
        [
          {
            id: 'acme/alpha#12',
            repo: 'acme/alpha',
            number: 12,
            title: 'Fix parser',
            url: 'https://github.com/acme/alpha/pull/12',
            classification: CLASSIFICATIONS.NEEDS_REWORK,
            priority: 1,
            localPath: 'D:\\Codex\\Projects\\alpha',
            localBranch: 'fix-parser',
            reasons: ['1 unresolved review thread(s)'],
            failingChecks: [],
            unresolvedThreads: [{ path: 'src/p.js', line: 5, comments: [] }],
          },
          {
            id: 'acme/beta#12',
            repo: 'acme/beta',
            number: 12,
            title: 'Docs update',
            url: 'https://github.com/acme/beta/pull/12',
            classification: CLASSIFICATIONS.READY,
            priority: 4,
            checksComplete: true,
            reviewThreadsComplete: false,
            reasons: ['approved and checks passing'],
            failingChecks: [],
            unresolvedThreads: [],
          },
          {
            id: 'acme/beta#99',
            repo: 'acme/beta',
            number: 99,
            title: 'Add feature',
            url: 'https://github.com/acme/beta/pull/99',
            classification: CLASSIFICATIONS.CI_RED,
            priority: 3,
            reasons: ['1 failing check(s)'],
            failingChecks: [{ name: 'test', conclusion: 'FAILURE' }],
            unresolvedThreads: [],
          },
        ],
        { author: '@me', projectsDir: 'D:\\Codex\\Projects' }
      );

      const all = listPrs(db);
      assert.equal(all.length, 3);
      assert.equal(all[0].id, 'acme/alpha#12');
      assert.equal(all[1].id, 'acme/beta#99');
      assert.equal(all[2].id, 'acme/beta#12');
      assert.equal(all[2].classification, 'WAITING');

      const actionable = listPrs(db, { needsAction: true });
      assert.equal(actionable.length, 2);
      assert.deepEqual(
        actionable.map((p) => p.id),
        ['acme/alpha#12', 'acme/beta#99']
      );

      // Unique number
      assert.equal(findPr(db, '99').id, 'acme/beta#99');
      assert.equal(findPr(db, '#99').id, 'acme/beta#99');
      assert.deepEqual(findPr(db, '#99').reasons, ['1 failing check(s)']);

      // Repo#number
      assert.equal(findPr(db, 'acme/alpha#12').id, 'acme/alpha#12');

      // URL
      assert.equal(
        findPr(db, 'https://github.com/acme/beta/pull/12/').id,
        'acme/beta#12'
      );

      // Ambiguous number
      assert.throws(() => findPr(db, '12'), /Multiple PRs match #12/);

      // Not found
      assert.throws(() => findPr(db, '404'), /No synced PR found/);
    } finally {
      db.close();
    }
  });

  it('reads legacy rows but does not treat old READY or branch guesses as verified', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'prpulse-db-'));
    tempDirs.push(dir);
    const db = openDatabase(path.join(dir, 'legacy.db'));
    try {
      db.exec(`INSERT INTO pull_requests (
        id, repo, number, title, url, head_ref, local_branch, local_path,
        classification, priority, reasons_json, failing_checks_json,
        unresolved_threads_json, raw_json, synced_at
      ) VALUES (
        'acme/demo#4', 'acme/demo', 4, 'Older snapshot', 'https://github.com/acme/demo/pull/4',
        'change', 'change', 'D:/fixture/demo', 'READY', 4, '["approved and checks passing"]',
        '[]', '[]', '{"statusCheckRollup":[],"reviewThreads":[]}', '2026-10-01T00:00:00Z'
      )`);
      const pr = findPr(db, '4');
      assert.equal(pr.classification, 'WAITING');
      assert.equal(pr.priority, 5);
      assert.equal(pr.checkoutMatch, 'unverified');
      assert.equal(pr.headOid, null);
      assert.equal(pr.checksComplete, false);
      assert.match(pr.reasons.join(' '), /run prpulse sync/i);
      assert.equal(pr.syncedAt, '2026-10-01T00:00:00Z');
    } finally {
      db.close();
    }
  });
});
