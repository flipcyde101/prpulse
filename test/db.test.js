import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { CLASSIFICATIONS } from '../src/classifier.js';
import { findPr, listPrs, openDatabase, readCurrentPrIdentity, replaceOpenPrs } from '../src/db.js';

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
  it('keeps the synced head for lab receipts and actions evidence alongside the evidence snapshot', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'prpulse-db-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'prpulse.db');
    const headOid = 'b'.repeat(40);
    const db = openDatabase(dbPath);
    try {
      replaceOpenPrs(db, [{
        id: 'acme/demo#5', repo: 'acme/demo', number: 5, title: 'Change',
        url: 'https://github.com/acme/demo/pull/5', headOid, headRepo: 'fork/demo',
        classification: CLASSIFICATIONS.READY, priority: 4,
        checksComplete: true, reviewThreadsComplete: true, evidenceIssues: [],
        reasons: ['clean'], failingChecks: [], unresolvedThreads: [], raw: { number: 5 },
      }], { author: '@me', projectsDir: dir });
      db.prepare('INSERT INTO lab_receipts (build_id, repo, pr_number, commit_oid, finished_at, receipt_json) VALUES (?, ?, ?, ?, ?, ?)')
        .run('build-1', 'acme/demo', 5, headOid, '2026-11-20T00:00:00Z',
          JSON.stringify({ buildId: 'build-1', testStatus: 'PASS', scope: { fingerprint: 'f1' } }));

      const stored = JSON.parse(db.prepare('SELECT raw_json FROM pull_requests').get().raw_json);
      assert.equal(stored.headOid, headOid);
      assert.equal(stored._prpulse.headOid, headOid);
      assert.equal(stored._prpulse.headRepo, 'fork/demo');

      const pr = findPr(db, '5');
      assert.equal(pr.classification, CLASSIFICATIONS.READY);
      assert.equal(pr.headOid, headOid);
      assert.equal(pr.raw._prpulse, undefined);
      assert.deepEqual(pr.labReceipts.map((r) => [r.buildId, r.latestForScope]), [['build-1', true]]);
    } finally {
      db.close();
    }
    assert.equal(readCurrentPrIdentity(dbPath, 'https://github.com/acme/demo/pull/5').headOid, headOid);
  });

  it('downgrades a v0.1.0 READY row but still joins its lab receipts by head', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'prpulse-db-'));
    tempDirs.push(dir);
    const headOid = 'c'.repeat(40);
    const db = openDatabase(path.join(dir, 'v010.db'));
    try {
      db.prepare(`INSERT INTO pull_requests (
        id, repo, number, title, url, classification, priority, reasons_json,
        failing_checks_json, unresolved_threads_json, raw_json, synced_at
      ) VALUES ('acme/demo#6', 'acme/demo', 6, 'v0.1.0 row', 'https://github.com/acme/demo/pull/6',
        'READY', 4, '["clean merge state"]', '[]', '[]', ?, '2026-11-29T00:00:00Z')`)
        .run(JSON.stringify({ headOid }));
      db.prepare('INSERT INTO lab_receipts (build_id, repo, pr_number, commit_oid, finished_at, receipt_json) VALUES (?, ?, ?, ?, ?, ?)')
        .run('build-2', 'acme/demo', 6, headOid, '2026-11-21T00:00:00Z',
          JSON.stringify({ buildId: 'build-2', testStatus: 'FAIL', scope: { fingerprint: 'f2' } }));
      const pr = findPr(db, '6');
      assert.equal(pr.classification, CLASSIFICATIONS.WAITING);
      assert.equal(pr.headOid, headOid);
      assert.equal(pr.labReceipts.length, 1);
      assert.match(pr.reasons.join(' '), /run prpulse sync/i);
    } finally {
      db.close();
    }
  });
});
