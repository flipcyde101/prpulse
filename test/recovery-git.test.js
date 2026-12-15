import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';

const bin = path.resolve(import.meta.dirname, '../bin/prpulse.js');
const updatedAt = '2026-12-14T10:00:00Z';

function manifest(root) {
  return fs.readdirSync(root, { recursive: true }).sort().map((relative) => {
    const file = path.join(root, relative);
    const stat = fs.lstatSync(file);
    const digest = stat.isFile() ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null;
    return [relative, digest, stat.mtimeMs];
  });
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prpulse-repo-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'local repo');
  fs.mkdirSync(repo);
  const input = path.join(root, 'snapshot.json');
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, TEMP: root, TMP: root, TMPDIR: root,
    GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Test', GIT_COMMITTER_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  function git(args, stdin = '') {
    const child = spawnSync('git', args, { cwd: repo, env, input: stdin, encoding: 'utf8', windowsHide: true });
    assert.equal(child.status, 0, child.error?.message ?? child.stderr);
    return child.stdout.trim();
  }
  git(['init', '--template=', '--quiet', '--initial-branch=main', '.']);
  const objectIds = new Map();
  function tree(files) {
    const entries = Object.entries(files).map(([name, text]) => {
      if (!objectIds.has(text)) objectIds.set(text, git(['hash-object', '-w', '--stdin'], text));
      return '100644 blob ' + objectIds.get(text) + '\t' + name + '\0';
    });
    return git(['mktree', '-z'], entries.join(''));
  }
  function commit(files, ...parents) {
    const args = parents.flatMap((parent) => ['-p', parent]);
    return git(['commit-tree', tree(files), ...args, '-m', 'synthetic']);
  }
  const filename = 'same path.txt';
  const original = { '.gitattributes': '*.txt merge=guard\n', [filename]: 'a\nb\nc\nd\ne\nf\ng\n' };
  const ancestor = commit(original);
  const upstream = { ...original, [filename]: 'upstream\nb\nc\nd\ne\nf\ng\n' };
  const base = commit({ ...upstream, 'base.txt': 'unrelated' }, ancestor);
  // The source HEAD deliberately disagrees with both pins. Keep an index,
  // unstaged changes, an untracked file, local drivers and a replacement ref.
  git(['update-ref', 'refs/heads/main', ancestor]);
  git(['read-tree', ancestor]);
  fs.writeFileSync(path.join(repo, filename), 'dirty work in progress');
  fs.writeFileSync(path.join(repo, 'untracked'), 'untracked work');
  fs.writeFileSync(path.join(repo, '.gitattributes'), original['.gitattributes']);
  git(['config', 'merge.guard.driver', 'false']);
  git(['update-ref', 'refs/replace/' + base, ancestor]);

  function simulate(mode, heads, { baseOid = base, verification, reviewDecision, extraEnv = {}, source = repo } = {}) {
    const prs = heads.map((headOid, i) => ({
      repo: 'example/widget', number: i + 1, baseOid, headOid, state: 'OPEN', updatedAt,
      changedFiles: ['stale.txt'], upstreamFiles: [], mergeable: 'MERGEABLE', reviewDecision,
    }));
    fs.writeFileSync(input, JSON.stringify({ schemaVersion: 1, asOf: updatedAt, prs, verification }));
    const before = manifest(repo);
    const child = spawnSync(process.execPath, [bin, 'recovery', '--input', input, '--simulate', mode, '--repo', source, '--json'], {
      cwd: root, encoding: 'utf8', windowsHide: true,
      env: {
        ...env, GIT_DIR: path.join(repo, '.git'), GIT_INDEX_FILE: path.join(repo, '.git', 'index'),
        GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'merge.guard.driver', GIT_CONFIG_VALUE_0: 'false',
        GIT_TRACE: path.join(root, 'trace'), PRPULSE_DB: path.join(root, 'db'), ...extraEnv,
      },
    });
    assert.deepEqual(manifest(repo), before, 'source refs, objects, index, config, logs and worktree must stay unchanged');
    assert.deepEqual(fs.readdirSync(root).sort(), ['local repo', 'snapshot.json']);
    if (child.status === 1) return { exit: 1, error: JSON.parse(child.stderr).error };
    assert.ok(child.status === 0 || child.status === 2, child.error?.message ?? child.stderr);
    const result = JSON.parse(child.stdout);
    assert.equal(result.mode, mode);
    const rows = [...result.queue].sort((a, b) => a.number - b.number);
    return { exit: child.status, rows, failures: result.failedSimulations };
  }
  return { repo, git, commit, tree, filename, original, ancestor, upstream, base, simulate };
}

it('merges exact local commits, separating conflicts, squash equivalents, clean changes, overlap and ancestry', (t) => {
  const { commit, filename, original, ancestor, upstream, base, simulate } = fixture(t);
  const conflict = commit({ ...original, [filename]: 'other\nb\nc\nd\ne\nf\ng\n' }, ancestor);
  const squash = commit(upstream, ancestor);
  const clean = commit({ ...original, 'new feature.txt': 'feature' }, ancestor);
  const overlap = commit({ ...original, [filename]: 'a\nb\nc\nd\ne\nf\nlast\n' }, ancestor);
  const report = simulate('merge', [conflict, squash, clean, overlap, ancestor]);
  assert.equal(report.exit, 0, JSON.stringify(report));
  const [blocked, replaced, merged, uncertain, landed] = report.rows;
  assert.equal(blocked.status, 'RECOVERABLE_CONFLICT');
  assert.equal(blocked.simulation.mergeBaseOid, ancestor);
  assert.equal(blocked.simulation.outcome, 'CONFLICT');
  assert.equal(blocked.simulation.resultFiles, null);
  assert.deepEqual(blocked.evidence.changedFiles, [filename]);
  assert.deepEqual(blocked.evidence.upstreamFiles, ['base.txt', filename]);
  assert.deepEqual(blocked.evidence.conflictFiles, [filename]);
  assert.equal(blocked.job.headOid, conflict);
  assert.equal(blocked.job.baseOid, base);
  assert.equal(blocked.job.verification.selection, 'MANUAL');
  assert.equal(blocked.job.verification.primary, null);
  assert.equal(blocked.job.verification.pathsComplete, false);
  assert.match(blocked.job.verification.reason, /unknown.*full suite/i);
  assert.equal(replaced.status, 'SUPERSEDED');
  assert.deepEqual(replaced.simulation.resultFiles, []);
  assert.equal(merged.status, 'CLEAN');
  assert.deepEqual(merged.simulation.resultFiles, ['new feature.txt']);
  assert.deepEqual(merged.evidence.conflictFiles, []);
  assert.equal(uncertain.status, 'OVERLAP_UNCERTAIN');
  assert.equal(uncertain.simulation.outcome, 'CLEAN');
  assert.deepEqual(uncertain.evidence.overlapFiles, [filename]);
  assert.equal(landed.status, 'LANDED');
  for (const item of [replaced, merged, uncertain, landed]) assert.equal(item.job, null);
});

it('refuses a valid repository outside the working directory before simulation', (t) => {
  const { repo, base, ancestor } = fixture(t);
  const workspace = path.join(path.dirname(repo), 'work');
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'snapshot.json'), JSON.stringify({
    schemaVersion: 1, asOf: updatedAt,
    prs: [{ repo: 'example/widget', number: 1, state: 'OPEN', updatedAt, baseOid: base, headOid: ancestor }],
  }));
  const before = manifest(repo);
  const child = spawnSync(process.execPath, [bin, 'recovery', '--input', 'snapshot.json', '--simulate', 'merge',
    '--repo', repo, '--json'], { cwd: workspace, encoding: 'utf8', windowsHide: true });
  assert.equal(child.status, 1, child.stderr);
  assert.equal(child.stdout, '');
  assert.equal(JSON.parse(child.stderr).error.code, 'INVALID_REPO');
  assert.deepEqual(manifest(repo), before);
});

it('accepts a directly selected Git directory without requiring a nested .git', (t) => {
  const { repo, ancestor, simulate } = fixture(t);
  const report = simulate('merge', [ancestor], { source: path.join(repo, '.git') });
  assert.equal(report.exit, 0, JSON.stringify(report));
  assert.equal(report.rows[0].simulation.outcome, 'LANDED');
});

it('uses a trusted Git executable without PATH and rejects a relative override', (t) => {
  const { simulate, ancestor } = fixture(t);
  const result = simulate('merge', [ancestor], { extraEnv: { PATH: '' } });
  assert.equal(result.exit, 0, JSON.stringify(result));
  assert.equal(result.rows[0].status, 'LANDED');
  const invalid = simulate('merge', [ancestor], { extraEnv: { PRPULSE_GIT: 'git' } });
  assert.equal(invalid.exit, 2);
  assert.equal(invalid.rows[0].simulation.error.code, 'GIT_UNAVAILABLE');
  assert.equal(invalid.rows[0].job, null);
});

it('keeps targeted verification for requested changes after a clean simulation with known paths', (t) => {
  const { commit, original, ancestor, simulate } = fixture(t);
  const head = commit({ ...original, 'feature.js': 'export const enabled = true;' }, ancestor);
  const targeted = { id: 'feature', covers: ['feature.js'], command: ['node', '--test', 'feature.test.js'] };
  const fallback = { id: 'full', command: ['node', '--test'] };
  const verification = [{ repo: 'example/widget', suites: [targeted], fallback }];
  for (const mode of ['merge', 'rebase']) {
    const report = simulate(mode, [head], { verification, reviewDecision: 'CHANGES_REQUESTED' });
    assert.equal(report.exit, 0, JSON.stringify(report));
    const [row] = report.rows;
    assert.equal(row.simulation.outcome, 'CLEAN');
    assert.deepEqual(row.simulation.resultFiles, ['feature.js']);
    assert.equal(row.status, 'REWORK');
    const plan = row.job.verification;
    assert.deepEqual(plan.paths, ['feature.js']);
    assert.equal(plan.selection, 'TARGETED');
    assert.deepEqual(plan.primary, targeted);
    assert.deepEqual(plan.fallback, fallback);
  }
});

it('requires the full suite when a conflict obscures the result of an upstream rename', (t) => {
  const { commit, original, filename, ancestor, simulate } = fixture(t);
  const fork = commit({ ...original, 'old.txt': 'original' }, ancestor);
  const baseOid = commit({ ...original, [filename]: 'upstream', 'renamed.txt': 'original' }, fork);
  const head = commit({ ...original, [filename]: 'other', 'old.txt': 'edited' }, fork);
  const covers = ['old.txt', filename];
  const fallback = { id: 'full', command: ['node', '--test'] };
  const verification = [{
    repo: 'example/widget', fallback,
    suites: [{ id: 'known', covers, command: ['node', '--test', 'old.test.js'] }],
  }];
  for (const mode of ['merge', 'rebase']) {
    const report = simulate(mode, [head], { baseOid, verification });
    assert.equal(report.exit, 0, JSON.stringify(report));
    const [row] = report.rows;
    assert.equal(row.simulation.resultFiles, null);
    assert.deepEqual(row.evidence.conflictFiles, [filename]);
    assert.ok(row.evidence.upstreamFiles.includes('renamed.txt'));
    const plan = row.job.verification;
    assert.deepEqual(plan.paths, covers);
    assert.equal(plan.selection, 'FULL');
    assert.deepEqual(plan.primary, fallback);
    assert.equal(plan.pathsComplete, false);
    assert.match(plan.reason, /unknown.*full suite/i);
  }
});

it('replays commits in order, skips empty changes and stops at the first conflicting commit', (t) => {
  const { commit, filename, original, ancestor, upstream, simulate } = fixture(t);
  const firstFiles = { ...original, 'new.txt': 'first' };
  const first = commit(firstFiles, ancestor);
  const second = commit({ ...firstFiles, 'new.txt': 'second' }, first);
  const stopped = commit({ ...firstFiles, [filename]: 'other\nb\nc\nd\ne\nf\ng\n' }, first);
  const squash = commit(upstream, ancestor);
  const cherry = commit({ ...upstream, 'new.txt': 'cherry' }, squash);
  const report = simulate('rebase', [second, stopped, squash, cherry]);
  assert.equal(report.exit, 0, JSON.stringify(report));
  const [clean, blocked, equivalent, skipped] = report.rows;
  assert.equal(clean.status, 'CLEAN');
  assert.deepEqual(clean.simulation.replay, { total: 2, applied: 2, empty: 0, stoppedAt: null });
  assert.deepEqual(clean.simulation.resultFiles, ['new.txt']);
  assert.equal(blocked.status, 'RECOVERABLE_CONFLICT');
  assert.deepEqual(blocked.simulation.replay, { total: 2, applied: 1, empty: 0, stoppedAt: stopped });
  assert.deepEqual(blocked.evidence.conflictFiles, [filename]);
  assert.equal(blocked.job.strategy, 'rebase');
  assert.equal(equivalent.status, 'SUPERSEDED');
  assert.deepEqual(skipped.simulation.replay, { total: 2, applied: 1, empty: 1, stoppedAt: null });
});

it('holds missing commits, non-commits and unrelated or nonlinear histories without losing valid rows', (t) => {
  const { repo, commit, tree, original, ancestor, simulate } = fixture(t);
  const one = commit({ ...original, 'one.txt': 'one' }, ancestor);
  const two = commit({ ...original, 'two.txt': 'two' }, ancestor);
  const nonlinear = commit({ ...original, 'one.txt': 'one', 'two.txt': 'two' }, one, two);
  const unrelated = commit({ other: 'unrelated' });
  const result = simulate('rebase', ['a'.repeat(40), tree(original), unrelated, nonlinear, one]);
  assert.equal(result.exit, 2, JSON.stringify(result));
  assert.equal(result.failures, 4);
  assert.deepEqual(result.rows.slice(0, 4).map((row) => row.simulation.error.code),
    ['MISSING_COMMIT', 'MISSING_COMMIT', 'AMBIGUOUS_BASE', 'UNSUPPORTED_REBASE']);
  for (const item of result.rows.slice(0, 4)) {
    assert.equal(item.status, 'SIMULATION_FAILED');
    assert.equal(item.job, null);
    assert.equal(item.evidence.changedFiles, null);
  }
  assert.equal(result.rows[4].status, 'CLEAN');
  const retry = simulate('merge', [nonlinear]);
  assert.equal(retry.exit, 0);
  assert.equal(retry.rows[0].status, 'CLEAN');
  const inside = simulate('merge', [one], { extraEnv: { TEMP: repo, TMP: repo, TMPDIR: repo } });
  assert.equal(inside.error.code, 'TEMP_IN_REPO');
});
