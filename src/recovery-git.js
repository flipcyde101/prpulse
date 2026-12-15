import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeCommit } from './lab-receipts.js';
import { compare, recoveryPath, RecoveryError, validPath } from './recovery-input.js';

const MAX_REPLAY = 64;
const MAX_PACK = 64 * 1024 * 1024;
const GIT = process.platform === 'win32'
  ? { executable: 'C:\\Program Files\\Git\\cmd\\git.exe', localRoot: /^[a-z]:[/\\]/i }
  : { executable: '/usr/bin/git', localRoot: /^\/(?![/\\])/ };
const GIT_HELP = 'Set PRPULSE_GIT to the absolute path of a trusted Git executable or omit local simulation.';
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function fail(code, message) {
  throw new RecoveryError(code, message);
}

// Read only the explicit object store. Never invoke Git in the owner's repo,
// inherit its config, follow a .git file, or discover an enclosing checkout.
function objectStore(repo, temp) {
  try {
    const root = recoveryPath(repo);
    const dotGit = path.join(root, '.git');
    const metadata = fs.lstatSync(dotGit, { throwIfNoEntry: false });
    if (metadata && !metadata.isDirectory()) throw new Error();
    const git = metadata ? dotGit : root;
    const objects = path.join(git, 'objects');
    const parent = path.basename(root).toLowerCase() === '.git' ? path.dirname(root) : root;
    const relative = path.relative(parent, temp);
    if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) {
      fail('TEMP_IN_REPO', 'Choose a temporary directory outside the source repository.');
    }
    if (!fs.lstatSync(path.join(git, 'HEAD')).isFile() || !fs.lstatSync(objects).isDirectory() ||
        fs.existsSync(path.join(objects, 'info', 'alternates')) || fs.existsSync(path.join(git, 'shallow'))) {
      throw new Error();
    }
    return objects;
  } catch (err) {
    if (err instanceof RecoveryError) throw err;
    fail('INVALID_REPO', 'Use a complete clone or bare repository under the working directory without links or alternates.');
  }
}

function isolatedGit(cwd, objects) {
  const executable = process.env.PRPULSE_GIT ?? GIT.executable;
  if (!GIT.localRoot.test(executable)) fail('GIT_UNAVAILABLE', GIT_HELP);
  // Allowlist the runtime environment. In particular, ignore GIT_DIR, the
  // index, config injection, trace files, external drivers and replacement refs.
  const env = {
    PATH: path.dirname(executable), HOME: cwd, XDG_CONFIG_HOME: cwd, TEMP: cwd, TMP: cwd, TMPDIR: cwd,
    GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_NO_REPLACE_OBJECTS: '1',
    GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1',
    GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C',
    GIT_AUTHOR_NAME: 'PRPulse', GIT_COMMITTER_NAME: 'PRPulse',
    GIT_AUTHOR_EMAIL: 'simulation@example.invalid', GIT_COMMITTER_EMAIL: 'simulation@example.invalid',
    GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
  };
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot;
  if (objects) {
    // Git accepts C-quoted alternate paths, including a path-list separator.
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = JSON.stringify(objects.replaceAll(path.sep, '/'));
  }
  return (args, { input = '', allowOne = false, pack = false } = {}) => {
    const child = spawnSync(executable, args, {
      cwd, env, input, shell: false, windowsHide: true, timeout: 15000, maxBuffer: pack ? MAX_PACK : 4 * 1024 * 1024,
    });
    if (child.error?.code === 'ENOENT') fail('GIT_UNAVAILABLE', GIT_HELP);
    if (child.error?.code === 'ETIMEDOUT') fail('GIT_TIMEOUT', 'A Git step exceeded 15 seconds. Retry with a smaller history.');
    if (child.error?.code === 'ENOBUFS') fail('GIT_LIMIT', 'Local Git output exceeded the simulation limits. Inspect manually.');
    if (child.error || (child.status !== 0 && !(allowOne && child.status === 1))) {
      fail('GIT_FAILED', 'Local ' + args[0] + ' failed. Check Git support and complete local objects.');
    }
    if (pack) return child.stdout;
    try {
      return { text: decoder.decode(child.stdout), status: child.status };
    } catch {
      fail('INVALID_PATH', 'Simulation requires UTF-8 Git paths.');
    }
  };
}

function oid(text) {
  const value = normalizeCommit(text.trim());
  if (!value) fail('GIT_OUTPUT', 'Expected a full object ID from Git.');
  return value;
}

function files(parts) {
  const paths = parts.filter(Boolean);
  if (paths.length > 10000 || !paths.every(validPath)) {
    fail('INVALID_PATH', 'Expected at most 10000 printable, relative Git paths.');
  }
  return [...new Set(paths)].sort(compare);
}

function diff(git, left, right) {
  const { text } = git([
    'diff-tree', '-r', '--no-commit-id', '--name-only', '--no-renames', '-z',
    '--no-ext-diff', '--no-textconv', left, right, '--',
  ]);
  return files(text.split('\0'));
}

function mergeTree(git, onto, change, parent) {
  const args = ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', '--merge-base=' + parent];
  const { status, text } = git([...args, onto, change], { allowOne: true });
  const [tree, ...names] = text.split('\0');
  const conflictFiles = files(names);
  if ((status === 1) !== (conflictFiles.length > 0)) {
    fail('GIT_OUTPUT', 'Could not identify every conflict path. Inspect the pinned changes manually.');
  }
  return { tree: oid(tree), conflictFiles };
}

function linearHistory(git, base, head) {
  const history = git([
    'rev-list', '--parents', '--reverse', '--topo-order', '--max-count=' + (MAX_REPLAY + 1), base + '..' + head,
  ]).text.trim().split(/\r?\n/).map((line) => line.split(' ').map(oid));
  if (history.length > MAX_REPLAY || history.some((line) => line.length !== 2)) {
    fail('UNSUPPORTED_REBASE', 'Replay requires at most 64 linear commits. Try --simulate merge.');
  }
  return history;
}

// Replay one patch at a time. The original parent is the three-way base.
// Synthetic parent commits and merge objects live only in the disposable store.
function replay(git, base, head, baseTree, history) {
  const progress = { total: history.length, applied: 0, empty: 0, stoppedAt: null };
  let onto = base;
  let tree = baseTree;
  for (const [commit, parent] of history) {
    const step = mergeTree(git, onto, commit, parent);
    if (step.conflictFiles.length) {
      progress.stoppedAt = commit;
      return { ...step, replay: progress };
    }
    if (tree === step.tree) {
      progress.empty++;
      continue;
    }
    tree = step.tree;
    progress.applied++;
    if (commit !== head) {
      onto = oid(git(['commit-tree', tree, '-p', onto, '-m', 'PRPulse isolated replay']).text);
    }
  }
  return { tree, conflictFiles: [], replay: progress };
}

// Even a write to a bare repo can refresh the mtime of a matching loose object
// in an alternate. Export just the required snapshots, without their ancestors.
// No Git operation that writes objects receives access to the source store.
function copySnapshots(read, git, commits) {
  const objects = read(['rev-list', '--objects', '--no-object-names', '--no-walk=unsorted', ...new Set(commits)]).text;
  const pack = read(['pack-objects', '--stdout', '--quiet', '--threads=1', '--window=0'], { input: objects, pack: true });
  git(['index-pack', '--stdin'], { input: pack });
}

function simulate(read, git, mode, { baseOid: base, headOid: head }) {
  const bases = read(['merge-base', '--all', base, head], { allowOne: true }).text.trim().split(/\r?\n/);
  if (bases.length !== 1 || !bases[0]) {
    fail('AMBIGUOUS_BASE', 'Expected one common ancestor. Check the pins and supply complete, related histories.');
  }
  const mergeBaseOid = oid(bases[0]);
  const evidence = {
    mode, mergeBaseOid, changedFiles: diff(read, mergeBaseOid, head), upstreamFiles: diff(read, mergeBaseOid, base),
    resultFiles: [], conflictFiles: [], replay: null,
  };
  if (mergeBaseOid === head) return { ...evidence, outcome: 'LANDED' };
  if (!evidence.changedFiles.length) return { ...evidence, outcome: 'NO_CHANGES' };

  const history = mode === 'rebase' ? linearHistory(read, base, head) : [];
  copySnapshots(read, git, [base, head, mergeBaseOid, ...history.flat()]);
  const baseTree = oid(git(['rev-parse', '--verify', base + '^{tree}']).text);
  const merge = mergeTree(git, base, head, mergeBaseOid);
  // A squash may already contain the net patch even if replaying an early
  // intermediate version would conflict. Check the whole change first.
  if (!merge.conflictFiles.length && merge.tree === baseTree) {
    return { ...evidence, outcome: 'SUPERSEDED' };
  }
  const result = mode === 'merge' ? merge : replay(git, base, head, baseTree, history);
  const conflict = result.conflictFiles.length > 0;
  return {
    ...evidence, conflictFiles: result.conflictFiles, replay: result.replay ?? null,
    outcome: conflict ? 'CONFLICT' : result.tree === baseTree ? 'SUPERSEDED' : 'CLEAN',
    resultFiles: conflict ? null : diff(git, baseTree, result.tree),
  };
}

function simulatePair(temp, objects, mode, pr) {
  const pins = [pr.baseOid, pr.headOid];
  if (!pins.every((pin) => typeof pin === 'string' && normalizeCommit(pin) === pin)) {
    fail('INVALID_PIN', 'Supply full lowercase base and head commit IDs.');
  }
  const dir = fs.mkdtempSync(path.join(temp, 'prpulse-sim-'));
  try {
    const git = isolatedGit(dir);
    git(['init', '--bare', '--quiet', '--template=', '--initial-branch=unused', '.']);
    const read = isolatedGit(dir, objects);

    // A tag or tree must never silently peel to a different commit.
    const objectsFound = read(['cat-file', '--batch-check=%(objectname) %(objecttype)'], {
      input: pins.join('\n') + '\n',
    }).text.trim().split(/\r?\n/);
    if (!pins.every((pin, i) => objectsFound[i] === pin + ' commit')) {
      fail('MISSING_COMMIT', 'Both pins must be full commit objects in this local repository. Check the snapshot and clone.');
    }
    return simulate(read, git, mode, pr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function simulateRecovery(prs, repo, mode) {
  if (!['merge', 'rebase'].includes(mode) || new Set(prs.map((pr) => pr.repo)).size !== 1) {
    fail('INVALID_SIMULATION', 'Use merge or rebase with PRs from exactly one repository per simulation.');
  }
  const temp = fs.realpathSync(os.tmpdir());
  const objects = objectStore(repo, temp);
  const results = new Map();
  for (const pr of prs) {
    try {
      results.set(pr.id, simulatePair(temp, objects, mode, pr));
    } catch (err) {
      if (!(err instanceof RecoveryError)) throw err;
      results.set(pr.id, { mode, outcome: 'FAILED', error: { code: err.code, message: err.message } });
    }
  }
  return results;
}
