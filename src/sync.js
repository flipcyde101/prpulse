import { classifyPr } from './classifier.js';
import { openDatabase, replaceOpenPrs } from './db.js';
import { defaultExecGh, fetchOpenPrs, fetchPrDetails } from './gh.js';
import { matchCheckoutForPr, scanProjectsDir } from './scanner.js';

export const DEFAULT_AUTHOR = '@me';

/**
 * Folder to scan for local checkouts when --projects-dir is not given:
 * PRPULSE_PROJECTS_DIR if set, otherwise the current working directory.
 */
export function defaultProjectsDir(env = process.env, cwd = process.cwd()) {
  const fromEnv = typeof env.PRPULSE_PROJECTS_DIR === 'string' ? env.PRPULSE_PROJECTS_DIR.trim() : '';
  return fromEnv || cwd;
}

/**
 * Sync open GitHub PRs, map them to local checkouts, classify, and persist to SQLite.
 */
export async function syncPrs({
  projectsDir = defaultProjectsDir(),
  author = DEFAULT_AUTHOR,
  dbPath,
  execGh = defaultExecGh,
  execGit,
  limit = 100,
} = {}) {
  const [checkouts, openPrs] = await Promise.all([
    scanProjectsDir(projectsDir, execGit ? { execGit } : undefined),
    fetchOpenPrs({ author, limit, execGh }),
  ]);

  const records = [];
  const countsByClassification = {};

  for (const summary of openPrs) {
    const details = await fetchPrDetails(summary.repo, summary.number, { execGh });
    const result = classifyPr(details);
    const checkout = matchCheckoutForPr(checkouts, details.repo, details.headRef);

    countsByClassification[result.classification] =
      (countsByClassification[result.classification] || 0) + 1;

    records.push({
      id: `${details.repo}#${details.number}`,
      repo: details.repo,
      number: details.number,
      title: details.title,
      url: details.url,
      author: details.author || summary.author,
      headRef: details.headRef,
      headOid: details.headOid,
      baseRef: details.baseRef,
      isDraft: details.isDraft,
      mergeable: details.mergeable,
      mergeStateStatus: details.mergeStateStatus,
      reviewDecision: details.reviewDecision,
      classification: result.classification,
      priority: result.priority,
      localPath: checkout?.localPath || null,
      localBranch: checkout?.localBranch || null,
      reasons: result.reasons,
      failingChecks: result.failingChecks,
      unresolvedThreads: result.unresolvedThreads,
      raw: details,
      updatedAt: details.updatedAt || summary.updatedAt,
    });
  }

  records.sort((a, b) => a.priority - b.priority);

  const db = openDatabase(dbPath);
  try {
    replaceOpenPrs(db, records, {
      author,
      projectsDir,
      syncedAt: new Date().toISOString(),
    });
  } finally {
    db.close();
  }

  return {
    syncedCount: records.length,
    checkoutsFound: checkouts.length,
    countsByClassification,
    prs: records,
  };
}
