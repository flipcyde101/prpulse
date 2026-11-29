import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CLASSIFICATIONS, NEEDS_ACTION_SET, PRIORITY_ORDER } from './classifier.js';
import { normalizeCommit } from './lab-receipts.js';

/**
 * Resolve the SQLite database path.
 */
export function resolveDbPath(explicitPath) {
  if (explicitPath) return path.resolve(explicitPath);
  if (process.env.PRPULSE_DB) return path.resolve(process.env.PRPULSE_DB);
  return path.join(os.homedir(), '.prpulse', 'prpulse.db');
}

/**
 * Open (and initialize if needed) the prpulse SQLite database.
 */
export function openDatabase(dbPath) {
  const resolved = resolveDbPath(dbPath);
  if (resolved !== ':memory:') {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
  }

  const db = new DatabaseSync(resolved);
  db.exec(`
    PRAGMA journal_mode = WAL;

    CREATE TABLE IF NOT EXISTS pull_requests (
      id TEXT PRIMARY KEY,
      repo TEXT NOT NULL,
      number INTEGER NOT NULL,
      title TEXT NOT NULL,
      url TEXT NOT NULL,
      author TEXT,
      head_ref TEXT,
      base_ref TEXT,
      is_draft INTEGER NOT NULL DEFAULT 0,
      mergeable TEXT,
      merge_state_status TEXT,
      review_decision TEXT,
      classification TEXT NOT NULL,
      priority INTEGER NOT NULL,
      local_path TEXT,
      local_branch TEXT,
      reasons_json TEXT NOT NULL,
      failing_checks_json TEXT NOT NULL,
      unresolved_threads_json TEXT NOT NULL,
      raw_json TEXT NOT NULL,
      updated_at TEXT,
      synced_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_pull_requests_priority
      ON pull_requests (priority, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_pull_requests_number
      ON pull_requests (number);

    CREATE TABLE IF NOT EXISTS sync_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      author TEXT NOT NULL,
      projects_dir TEXT NOT NULL,
      pr_count INTEGER NOT NULL,
      synced_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS lab_receipts (
      build_id TEXT PRIMARY KEY,
      repo TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      commit_oid TEXT NOT NULL,
      finished_at TEXT NOT NULL,
      receipt_json TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_lab_receipts_pr_head
      ON lab_receipts (repo, pr_number, commit_oid, finished_at DESC, build_id);
  `);

  return db;
}

/** Insert a whole import or leave the existing evidence unchanged. */
export function saveLabReceipts(db, receipts) {
  const find = db.prepare('SELECT receipt_json FROM lab_receipts WHERE build_id = ?');
  const insert = db.prepare(
    'INSERT INTO lab_receipts (build_id, repo, pr_number, commit_oid, finished_at, receipt_json) VALUES (?, ?, ?, ?, ?, ?)'
  );
  let imported = 0;
  let unchanged = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    // A caller may list a correction before the original terminal receipt.
    const byDependency = [...receipts].sort((a, b) => Boolean(a.previousBuildId) - Boolean(b.previousBuildId));
    for (const receipt of byDependency) {
      if (receipt.previousBuildId) {
        const previous = find.get(receipt.previousBuildId);
        const parent = previous && JSON.parse(previous.receipt_json);
        if (!parent || parent.previousBuildId || parent.requestId !== receipt.queueRequestId ||
            parent.repo !== receipt.repo || parent.number !== receipt.number ||
            parent.commit !== receipt.commit || parent.tree !== receipt.tree ||
            parent.scope.fingerprint !== receipt.scope.fingerprint ||
            parent.finishedAt >= receipt.finishedAt || parent.buildStatus === 'SUCCESS') {
          throw new Error('Import the matching failed parent lab receipt before or with its correction.');
        }
      }
      const serialized = JSON.stringify(receipt);
      const previous = find.get(receipt.buildId);
      if (previous) {
        if (previous.receipt_json !== serialized) throw new Error('Conflicting lab receipt for ' + receipt.buildId + '.');
        unchanged += 1;
      } else {
        insert.run(receipt.buildId, receipt.repo, receipt.number, receipt.commit, receipt.finishedAt, serialized);
        imported += 1;
      }
    }
    db.exec('COMMIT');
    return { imported, unchanged };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** Read the receipt store without sync, schema initialization, or a write transaction. */
export function listLabReceipts(dbPath) {
  const db = new DatabaseSync(resolveDbPath(dbPath), { readOnly: true });
  try {
    const rows = db.prepare(
      'SELECT receipt_json FROM lab_receipts ORDER BY finished_at DESC, build_id LIMIT 10001'
    ).all();
    if (rows.length > 10000) throw new Error('Lab receipt store exceeds the export limit.');
    return rows.map((row) => JSON.parse(row.receipt_json));
  } finally {
    db.close();
  }
}

/** Read the current synced PR by exact URL without initializing or writing the database. */
export function readCurrentPrIdentity(dbPath, url) {
  const db = new DatabaseSync(resolveDbPath(dbPath), { readOnly: true });
  try {
    const rows = db.prepare(
      'SELECT id, repo, number, url, raw_json FROM pull_requests WHERE rtrim(url, \'/\') = ?'
    ).all(String(url).replace(/\/+$/, ''));
    if (rows.length !== 1) throw new Error('Expected exactly one synced PR for the supplied URL.');
    const raw = JSON.parse(rows[0].raw_json || '{}');
    return {
      id: rows[0].id,
      repo: rows[0].repo,
      number: rows[0].number,
      url: rows[0].url,
      headOid: normalizeCommit(raw.headOid ?? raw._prpulse?.headOid),
    };
  } finally {
    db.close();
  }
}

function labReceiptsForHead(db, repo, number, headOid) {
  if (!headOid) return [];
  const rows = db.prepare(
    'SELECT receipt_json FROM lab_receipts WHERE repo = ? AND pr_number = ? AND commit_oid = ? ORDER BY finished_at DESC, build_id'
  ).all(repo.toLowerCase(), number, headOid);
  const seenScopes = new Set();
  return rows.map((row) => {
    const receipt = JSON.parse(row.receipt_json);
    const latestForScope = !seenScopes.has(receipt.scope.fingerprint);
    seenScopes.add(receipt.scope.fingerprint);
    return { ...receipt, latestForScope };
  });
}

/**
 * Atomically replace stored open PRs with the latest sync snapshot.
 */
export function replaceOpenPrs(db, records, syncMeta) {
  const syncedAt = syncMeta.syncedAt || new Date().toISOString();
  const insertPr = db.prepare(`
    INSERT INTO pull_requests (
      id, repo, number, title, url, author, head_ref, base_ref,
      is_draft, mergeable, merge_state_status, review_decision,
      classification, priority, local_path, local_branch,
      reasons_json, failing_checks_json, unresolved_threads_json,
      raw_json, updated_at, synced_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?
    )
  `);

  const insertSync = db.prepare(`
    INSERT INTO sync_runs (author, projects_dir, pr_count, synced_at)
    VALUES (?, ?, ?, ?)
  `);

  db.exec('BEGIN');
  try {
    db.exec('DELETE FROM pull_requests');
    for (const r of records) {
      // Keep additive evidence in the existing JSON column. No schema migration is needed.
      const snapshot = {
        headRepo: r.headRepo || null,
        headOid: r.headOid || null,
        localHeadOid: r.localHeadOid || null,
        checkoutMatch: r.checkoutMatch || null,
        checksComplete: r.checksComplete === true,
        reviewThreadsComplete: r.reviewThreadsComplete === true,
        evidenceIssues: r.evidenceIssues || [],
        pendingChecks: r.pendingChecks || [],
      };
      insertPr.run(
        r.id,
        r.repo,
        r.number,
        r.title,
        r.url,
        r.author || null,
        r.headRef || null,
        r.baseRef || null,
        r.isDraft ? 1 : 0,
        r.mergeable || null,
        r.mergeStateStatus || null,
        r.reviewDecision || null,
        r.classification,
        r.priority,
        r.localPath || null,
        r.localBranch || null,
        JSON.stringify(r.reasons || []),
        JSON.stringify(r.failingChecks || []),
        JSON.stringify(r.unresolvedThreads || []),
        JSON.stringify({
          ...r.raw,
          ...(r.headOid == null ? {} : { headOid: r.headOid }),
          _prpulse: snapshot,
        }),
        r.updatedAt || null,
        syncedAt
      );
    }

    insertSync.run(
      syncMeta.author || '@me',
      syncMeta.projectsDir || '',
      records.length,
      syncedAt
    );

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function hydrateRow(db, row) {
  const { _prpulse: snapshot, ...raw } = JSON.parse(row.raw_json || '{}');
  const headOid = normalizeCommit(raw.headOid ?? snapshot?.headOid);
  const checksComplete = snapshot?.checksComplete === true;
  const reviewThreadsComplete = snapshot?.reviewThreadsComplete === true;
  const evidenceIssues = snapshot?.evidenceIssues || ['Legacy snapshot: evidence completeness unknown'];
  const unverifiedReady = row.classification === CLASSIFICATIONS.READY && (
    !checksComplete || !reviewThreadsComplete || evidenceIssues.length > 0
  );
  const classification = unverifiedReady ? CLASSIFICATIONS.WAITING : row.classification;
  return {
    id: row.id,
    repo: row.repo,
    number: row.number,
    title: row.title,
    url: row.url,
    author: row.author,
    headRef: row.head_ref,
    headRepo: snapshot?.headRepo || null,
    headOid,
    baseRef: row.base_ref,
    isDraft: raw.isDraft === null ? null : Boolean(row.is_draft),
    mergeable: row.mergeable,
    mergeStateStatus: row.merge_state_status,
    reviewDecision: row.review_decision,
    classification,
    priority: unverifiedReady ? PRIORITY_ORDER[classification] : row.priority,
    localPath: row.local_path,
    localBranch: row.local_branch,
    localHeadOid: snapshot?.localHeadOid || null,
    checkoutMatch: snapshot?.checkoutMatch || (row.local_path ? 'unverified' : null),
    reasons: unverifiedReady
      ? ['Cached readiness could not be verified; run prpulse sync']
      : JSON.parse(row.reasons_json || '[]'),
    failingChecks: JSON.parse(row.failing_checks_json || '[]'),
    pendingChecks: snapshot?.pendingChecks || [],
    unresolvedThreads: JSON.parse(row.unresolved_threads_json || '[]'),
    checksComplete,
    reviewThreadsComplete,
    evidenceIssues,
    raw,
    labReceipts: labReceiptsForHead(db, row.repo, row.number, headOid),
    updatedAt: row.updated_at,
    syncedAt: row.synced_at,
  };
}

/**
 * List stored PRs sorted by priority and recency.
 */
export function listPrs(db, { needsAction = false } = {}) {
  const rows = db
    .prepare(
      `SELECT * FROM pull_requests ORDER BY updated_at DESC, repo ASC, number ASC`
    )
    .all();

  const hydrated = rows.map((row) => hydrateRow(db, row)).sort((a, b) => a.priority - b.priority);
  if (!needsAction) return hydrated;
  return hydrated.filter((pr) => NEEDS_ACTION_SET.has(pr.classification));
}

/**
 * Find a single PR by URL, owner/repo#number, or PR number.
 */
export function findPr(db, identifier) {
  const query = String(identifier || '').trim();
  if (!query) {
    throw new Error('PR identifier is required (number, owner/repo#number, or URL).');
  }

  // Match URL
  if (/^https?:\/\//i.test(query)) {
    const normalizedUrl = query.replace(/\/+$/, '');
    const rows = db
      .prepare(`SELECT * FROM pull_requests WHERE rtrim(url, '/') = ?`)
      .all(normalizedUrl);
    if (rows.length === 1) return hydrateRow(db, rows[0]);
    if (rows.length === 0) {
      throw new Error(`No synced PR found matching URL: ${query}`);
    }
    return hydrateRow(db, rows[0]);
  }

  // Match owner/repo#number
  const repoNumMatch = query.match(/^([^/\s#]+\/[^/\s#]+)#(\d+)$/);
  if (repoNumMatch) {
    const id = `${repoNumMatch[1]}#${repoNumMatch[2]}`;
    const row = db
      .prepare(`SELECT * FROM pull_requests WHERE lower(id) = lower(?)`)
      .get(id);
    if (!row) {
      throw new Error(`No synced PR found matching ${id}`);
    }
    return hydrateRow(db, row);
  }

  // Match #number or number
  const numMatch = query.match(/^#?(\d+)$/);
  if (numMatch) {
    const num = Number.parseInt(numMatch[1], 10);
    const rows = db
      .prepare(`SELECT * FROM pull_requests WHERE number = ? ORDER BY repo ASC`)
      .all(num);
    if (rows.length === 0) {
      throw new Error(`No synced PR found with number #${num}`);
    }
    if (rows.length > 1) {
      const repos = rows.map((r) => r.id).join(', ');
      throw new Error(
        `Multiple PRs match #${num} (${repos}). Specify owner/repo#${num} or the full PR URL.`
      );
    }
    return hydrateRow(db, rows[0]);
  }

  throw new Error(
    `Invalid PR identifier "${query}". Use a PR number, owner/repo#number, or PR URL.`
  );
}
