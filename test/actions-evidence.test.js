import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { runCli } from '../src/cli.js';
import { openDatabase, replaceOpenPrs } from '../src/db.js';

const HEAD = 'a'.repeat(40);
const OLD = 'd'.repeat(40);
const MERGE = 'e'.repeat(40);
const BASE = 'f'.repeat(40);
const PR = 'https://github.com/upstream/widget/pull/42';
const CLI_TEST = ['node', '--test', 'test/cli.test.js'];

function suite(updates = {}) {
  return {
    name: 'unit',
    profile: 'node24',
    command: CLI_TEST,
    conclusion: 'success',
    stages: { source: 'success', setup: 'success', test: 'success' },
    nativeTestExit: [0],
    counts: { passed: 12, failed: 0, skipped: 1 },
    ...updates,
  };
}

function run(updates = {}, suites = [suite()]) {
  const runId = updates.runId ?? 1001;
  const runAttempt = updates.runAttempt ?? 1;
  return {
    runId,
    runAttempt,
    runUrl: 'https://github.com/upstream/widget/actions/runs/' + runId + '/attempts/' + runAttempt,
    workflow: 'CI',
    event: 'pull_request',
    status: 'completed',
    conclusion: 'success',
    commit: HEAD,
    finishedAt: '2026-11-28T10:00:00Z',
    suites,
    ...updates,
  };
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prpulse-actions-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dbPath = path.join(root, 'prpulse.db');
  const input = path.join(root, 'evidence.json');

  function syncHead(head) {
    const db = openDatabase(dbPath);
    try {
      replaceOpenPrs(db, [{
        id: 'Upstream/Widget#42', repo: 'Upstream/Widget', number: 42,
        title: 'Scoped checks', url: PR, priority: 3, classification: 'CI_RED',
        headOid: head, raw: { headOid: head },
      }], {});
    } finally {
      db.close();
    }
  }
  async function cli(...args) {
    let stdout = '';
    let stderr = '';
    const output = { stdout: { write: (s) => { stdout += s; } }, stderr: { write: (s) => { stderr += s; } } };
    const exit = await runCli([...args, '--db', dbPath], output);
    return { exit, stdout, stderr };
  }
  async function evidence(runs, extra = {}, ...flags) {
    await fs.writeFile(input, JSON.stringify({ schemaVersion: 1, pr: PR, head: HEAD, runs, ...extra }), 'utf8');
    return cli('actions-evidence', '--input', input, ...flags);
  }
  async function json(runs, extra = {}) {
    const out = await evidence(runs, extra, '--json');
    assert.equal(out.exit, 0, out.stderr);
    return JSON.parse(out.stdout);
  }
  syncHead(HEAD);
  return { dbPath, syncHead, cli, evidence, json };
}

it('separates overlapping suites and attempts, and passes only the selected scope', async (t) => {
  const lab = await fixture(t);
  const briefBefore = await lab.cli('brief', 'upstream/widget#42', '--json');
  const before = await fs.readFile(lab.dbPath);
  const full = suite({
    name: 'full', command: ['npm', 'test'], selection: 'full', counts: { passed: 40, failed: 0, skipped: 0 },
  });
  const result = await lab.json([
    run({}, [suite(), full]),
    run({ runAttempt: 2, finishedAt: '2026-11-28T11:00:00Z', conclusion: 'failure' }, [suite({
      conclusion: 'failure',
      stages: { source: 'success', setup: 'success', test: 'failure' },
      nativeTestExit: [1],
      counts: { passed: 3, failed: 2 },
    })]),
  ]);
  assert.equal(result.pr.currentness, 'CURRENT');
  assert.equal(result.exactHeadTested, true);
  const byId = Object.fromEntries(result.evidence.map((item) => [item.id, item]));
  const unit = byId['gha-1001-1-unit'];
  const all = byId['gha-1001-1-full'];
  const retry = byId['gha-1001-2-unit'];
  assert.equal(unit.passScope, 'SELECTED_ONLY');
  assert.deepEqual(unit.scope.namedFiles, ['test/cli.test.js']);
  assert.equal(all.passScope, 'FULL_SUITE');
  assert.deepEqual([unit.counts.passed, all.counts.passed], [12, 40]);
  assert.deepEqual(unit.overlaps, ['gha-1001-1-full']);
  assert.deepEqual([...all.overlaps].sort(), ['gha-1001-1-unit', 'gha-1001-2-unit']);
  assert.deepEqual([unit.latestForScope, all.latestForScope, retry.latestForScope], [false, true, true]);
  assert.equal(retry.testStatus, 'FAIL');
  assert.deepEqual(retry.nativeTestExits, [1]);
  assert.equal(retry.providerConclusion, 'failure');
  assert.equal(retry.failureStage, 'TEST_OR_FINALIZATION');

  assert.deepEqual(await fs.readFile(lab.dbPath), before);
  assert.equal((await lab.cli('brief', 'upstream/widget#42', '--json')).stdout, briefBefore.stdout);
  assert.deepEqual(JSON.parse((await lab.cli('lab-list', '--json')).stdout), []);
});

it('keeps a tested merge commit distinct and needs a parent witness to relate it', async (t) => {
  const lab = await fixture(t);
  const witness = { mergeCommit: MERGE, parents: [BASE, HEAD] };
  const result = await lab.json([
    run({ runId: 2001, commit: MERGE, mergeWitness: witness }),
    run({ runId: 2002, commit: MERGE }),
    run({ runId: 2003, commit: MERGE, mergeWitness: { mergeCommit: MERGE, parents: [BASE, OLD] } }),
    run({ runId: 2004, commit: MERGE, mergeWitness: { mergeCommit: BASE, parents: [BASE, HEAD] } }),
  ]);
  const byRun = Object.fromEntries(result.evidence.map((item) => [item.runId, item]));
  const merged = byRun[2001];
  assert.equal(merged.relation, 'MERGE_OF_HEAD');
  assert.equal(merged.commit, MERGE);
  assert.equal(merged.testedCommit, MERGE);
  assert.equal(merged.headCommit, HEAD);
  assert.equal(merged.mergeWitness.baseParent, BASE);
  assert.equal(merged.testStatus, 'PASS');
  assert.equal(merged.exactHeadTested, false);
  assert.equal(merged.latestForScope, true);
  for (const id of [2002, 2003, 2004]) {
    assert.equal(byRun[id].relation, 'UNRELATED');
    assert.equal(byRun[id].exactHeadTested, false);
    assert.equal(byRun[id].latestForScope, false);
    assert.equal(byRun[id].mergeWitness, null);
  }
  assert.equal(result.exactHeadTested, false);

  const self = await lab.evidence([run({ mergeWitness: witness })], {}, '--json');
  assert.equal(self.exit, 1);
  assert.match(self.stderr, /witness/);
  const short = await lab.evidence([run({ commit: MERGE, mergeWitness: { mergeCommit: MERGE, parents: [HEAD] } })], {}, '--json');
  assert.equal(short.exit, 1);
  assert.match(short.stderr, /Invalid merge witness/);
});

it('reports setup, source and skipped suites without inventing a native test result', async (t) => {
  const lab = await fixture(t);
  const command = (file) => ['node', '--test', 'test/' + file];
  const result = await lab.json([run({ conclusion: 'failure' }, [
    suite({
      name: 'setup', command: command('a.test.js'), conclusion: 'failure', nativeTestExit: undefined, counts: undefined,
      stages: { source: 'success', setup: 'failure', test: 'skipped' },
    }),
    suite({
      name: 'source', command: command('b.test.js'), conclusion: 'failure', nativeTestExit: undefined, counts: undefined,
      stages: { source: 'failure', setup: 'skipped', test: 'skipped' },
    }),
    suite({
      name: 'skip', command: command('c.test.js'), conclusion: 'skipped', nativeTestExit: undefined, counts: undefined,
      stages: { source: 'skipped', setup: 'skipped', test: 'skipped' },
    }),
    suite({ name: 'quiet', command: command('d.test.js'), nativeTestExit: undefined, counts: undefined }),
  ])]);
  const byName = Object.fromEntries(result.evidence.map((item) => [item.suite, item]));
  assert.equal(byName.setup.failureStage, 'SETUP');
  assert.equal(byName.source.failureStage, 'SOURCE');
  assert.equal(byName.skip.testStatus, 'SKIPPED');
  assert.equal(byName.skip.failureStage, null);
  assert.equal(byName.quiet.testStatus, 'UNKNOWN');
  assert.equal(byName.quiet.providerConclusion, 'success');
  for (const item of result.evidence) {
    assert.deepEqual(item.nativeTestExits, []);
    assert.equal(item.testedCommit, null);
    assert.equal(item.exactHeadTested, false);
    assert.equal(item.passScope, null);
    assert.deepEqual(item.counts, { passed: null, failed: null, skipped: null });
  }
  assert.equal(result.exactHeadTested, false);
  const text = await lab.evidence([run({}, [suite({
    conclusion: 'failure', nativeTestExit: undefined, counts: undefined,
    stages: { source: 'success', setup: 'failure', test: 'skipped' },
  })])]);
  assert.equal(text.exit, 0, text.stderr);
  assert.match(text.stdout, /setup, tests UNKNOWN, native exit unknown/);

  const claimed = await lab.evidence([run({}, [suite({
    conclusion: 'failure', stages: { source: 'success', setup: 'failure', test: 'skipped' },
  })])], {}, '--json');
  assert.equal(claimed.exit, 1);
  assert.match(claimed.stderr, /disagrees/);
});

it('never treats evidence for a stale or unknown PR head as the current exact head', async (t) => {
  const lab = await fixture(t);
  const stale = await lab.json([run({ commit: OLD })], { head: OLD });
  assert.equal(stale.pr.currentness, 'STALE');
  assert.equal(stale.pr.currentHead, HEAD);
  assert.equal(stale.pr.evidenceHead, OLD);
  assert.equal(stale.evidence[0].relation, 'EXACT_HEAD');
  assert.equal(stale.evidence[0].testStatus, 'PASS');
  assert.equal(stale.evidence[0].exactHeadTested, false);
  assert.equal(stale.exactHeadTested, false);

  lab.syncHead(null);
  const unknown = await lab.json([run()]);
  assert.equal(unknown.pr.currentness, 'UNKNOWN_HEAD');
  assert.equal(unknown.pr.currentHead, null);
  assert.equal(unknown.exactHeadTested, false);

  lab.syncHead(HEAD);
  const missing = await lab.evidence([run()], { pr: 'https://github.com/upstream/widget/pull/99' }, '--json');
  assert.equal(missing.exit, 1);
  assert.match(missing.stderr, /exactly one synced PR/);
  assert.equal((await lab.evidence([run()], { head: 'abc' }, '--json')).exit, 1);
});

it('preserves native and provider status and refuses raw logs, secrets and a second importer path', async (t) => {
  const lab = await fixture(t);
  const failing = suite({
    conclusion: 'failure',
    stages: { source: 'success', setup: 'success', test: 'failure' },
    nativeTestExit: 3,
    command: [...CLI_TEST, '--token=sekrit-value'],
  });
  const result = await lab.evidence([run({ conclusion: 'failure' }, [failing])], {}, '--json');
  assert.equal(result.exit, 0, result.stderr);
  const item = JSON.parse(result.stdout).evidence[0];
  assert.equal(item.testStatus, 'FAIL');
  assert.deepEqual(item.nativeTestExits, [3]);
  assert.equal(item.providerConclusion, 'failure');
  assert.equal(item.runConclusion, 'failure');
  assert.equal(item.providerStatus, 'completed');
  assert.equal(item.testedCommit, HEAD);
  assert.doesNotMatch(result.stdout, /sekrit-value/);

  for (const bad of [
    run({}, [suite({ log: 'SECRET=hunter2 raw output' })]),
    run({ env: { TOKEN: 'ghp_hunter2' } }),
  ]) {
    const refused = await lab.evidence([bad], {}, '--json');
    assert.equal(refused.exit, 1);
    assert.match(refused.stderr, /Unsupported field/);
    assert.doesNotMatch(refused.stdout + refused.stderr, /hunter2/);
  }
  const extra = await lab.evidence([run()], { token: 'hunter2' }, '--json');
  assert.equal(extra.exit, 1);
  assert.doesNotMatch(extra.stderr, /hunter2/);

  const none = await lab.cli('actions-evidence', '--json');
  assert.equal(none.exit, 1);
  assert.match(none.stderr, /Usage: prpulse actions-evidence/);
  assert.match((await lab.cli('--help')).stdout, /actions-evidence/);
  assert.deepEqual(JSON.parse((await lab.cli('lab-list', '--json')).stdout), []);
});
