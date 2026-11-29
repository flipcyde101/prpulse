import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const FULL_OID = /^[a-f0-9]{40}$/i;

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  '.next',
  'target',
  'vendor',
]);

/**
 * Normalize a GitHub remote URL into lowercase "owner/repo", or null if not GitHub.
 */
export function normalizeGithubRepo(remoteUrl) {
  const raw = String(remoteUrl || '').trim();
  if (!raw) return null;

  // HTTPS / HTTP: https://github.com/owner/repo.git
  const httpsMatch = raw.match(
    /^https?:\/\/(?:[^@]+@)?github\.com\/([^/]+)\/([^/\s]+?)(?:\.git)?\/?$/i
  );
  if (httpsMatch) {
    return `${httpsMatch[1]}/${httpsMatch[2]}`.toLowerCase();
  }

  // SSH SCP-like: git@github.com:owner/repo.git
  const scpMatch = raw.match(
    /^(?:[^@]+@)?github\.com:([^/]+)\/([^/\s]+?)(?:\.git)?\/?$/i
  );
  if (scpMatch) {
    return `${scpMatch[1]}/${scpMatch[2]}`.toLowerCase();
  }

  // SSH URI: ssh://git@github.com/owner/repo.git
  const sshMatch = raw.match(
    /^ssh:\/\/(?:[^@]+@)?github\.com(?::\d+)?\/([^/]+)\/([^/\s]+?)(?:\.git)?\/?$/i
  );
  if (sshMatch) {
    return `${sshMatch[1]}/${sshMatch[2]}`.toLowerCase();
  }

  return null;
}

/**
 * Parse `git remote -v` output into a deduplicated list of normalized GitHub owner/repo strings.
 */
export function parseGitRemotes(remoteOutput) {
  const repos = new Set();
  for (const line of String(remoteOutput || '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const repo = normalizeGithubRepo(parts[1]);
    if (repo) repos.add(repo);
  }
  return [...repos];
}

async function defaultExecGit(args, cwd) {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    windowsHide: true,
    timeout: 10_000,
  });
  return stdout;
}

/**
 * Recursively find directories containing a .git entry up to maxDepth.
 */
export async function findGitDirs(rootDir, { maxDepth = 3 } = {}) {
  const results = [];

  async function walk(currentDir, depth) {
    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    const hasGit = entries.some((entry) => entry.name === '.git');
    if (hasGit) {
      results.push(currentDir);
      return;
    }

    if (depth >= maxDepth) return;

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (SKIP_DIRS.has(entry.name)) continue;
      if (entry.name.startsWith('.')) continue;
      await walk(path.join(currentDir, entry.name), depth + 1);
    }
  }

  await walk(path.resolve(rootDir), 0);
  return results;
}

/**
 * Scan projectsDir and return metadata for every discovered git checkout.
 */
export async function scanProjectsDir(
  projectsDir,
  { maxDepth = 3, execGit = defaultExecGit } = {}
) {
  if (!projectsDir) return [];

  let stat;
  try {
    stat = await fs.stat(projectsDir);
  } catch {
    return [];
  }
  if (!stat.isDirectory()) return [];

  const gitDirs = await findGitDirs(projectsDir, { maxDepth });
  const checkouts = [];

  for (const dir of gitDirs) {
    try {
      const [remoteOut, headOut, oidOut, branchesOut] = await Promise.all([
        execGit(['remote', '-v'], dir),
        execGit(['rev-parse', '--abbrev-ref', 'HEAD'], dir).catch(() => ''),
        execGit(['rev-parse', '--verify', 'HEAD'], dir).catch(() => ''),
        execGit(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], dir).catch(
          () => ''
        ),
      ]);

      const repos = parseGitRemotes(remoteOut);
      if (repos.length === 0) continue;

      const branch = headOut.trim();
      const oid = oidOut.trim();
      const branches = branchesOut
        .split(/\r?\n/)
        .map((b) => b.trim())
        .filter(Boolean);

      checkouts.push({
        path: dir,
        repos,
        currentBranch: branch && branch !== 'HEAD' ? branch : null,
        headOid: FULL_OID.test(oid) ? oid.toLowerCase() : null,
        branches,
      });
    } catch {
      // Skip unreadable or broken git directories.
    }
  }

  return checkouts;
}

/**
 * Prefer a checked-out PR commit, then branch or remote hints. Names alone do not verify HEAD.
 */
export function matchCheckoutForPr(checkouts, repoNameWithOwner, headRef, { headRepo, headOid } = {}) {
  const targetRepo = String(repoNameWithOwner || '').toLowerCase();
  const sourceRepo = String(headRepo || '').toLowerCase();
  const candidates = checkouts.filter((c) => (
    (targetRepo && c.repos.includes(targetRepo)) || (sourceRepo && c.repos.includes(sourceRepo))
  ));
  if (candidates.length === 0) return null;

  const sourceCheckouts = sourceRepo ? candidates.filter((c) => c.repos.includes(sourceRepo)) : [];
  const exactHead = (c) => c.headOid?.toLowerCase() === headOid.toLowerCase();
  const exact = FULL_OID.test(headOid) && (sourceCheckouts.find(exactHead) || candidates.find(exactHead));
  const hints = sourceCheckouts.length > 0 ? sourceCheckouts : candidates;
  const onBranch = (c) => Boolean(headRef && c.currentBranch === headRef);
  const hasBranch = (c) => Boolean(headRef && c.branches.includes(headRef));
  const checkout = exact || hints.find(onBranch) || hints.find(hasBranch) || hints[0];

  return {
    localPath: checkout.path,
    localBranch: checkout.currentBranch,
    localHeadOid: checkout.headOid || null,
    branchMatches: onBranch(checkout),
    checkoutMatch: exact ? 'exact-head' : onBranch(checkout) || hasBranch(checkout)
      ? 'branch-name-only' : 'repository-only',
  };
}
