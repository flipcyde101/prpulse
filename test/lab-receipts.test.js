import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { runCli } from '../src/cli.js';
import { openDatabase, replaceOpenPrs } from '../src/db.js';

const HEAD = 'a'.repeat(40);
const NEXT = 'b'.repeat(40);
const TREE = 'c'.repeat(40);
const BUILD = '11111111-1111-4111-8111-111111111111';
const RETRY = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const FINISH = '2026-11-24T12:00:00.123456789Z';
const PR = 'https://github.com/upstream/widget/pull/42';

function request(requestId, command = ['npm', 'test']) {
  return {
    schemaVersion: 1,
    requestId,
    repository: 'https://github.com/fork/widget',
    commit: HEAD,
    tree: TREE,
    profile: 'node24',
    testCommand: command,
    extras: [],
    groups: [],
  };
}

function receipt(pin, id = BUILD, updates = {}) {
  return {
    requestId: pin.requestId,
    id,
    commit: pin.commit,
    tree: pin.tree,
    profile: pin.profile,
    testCommand: pin.testCommand,
    status: 'SUCCESS',
    stepStatuses: ['SUCCESS', 'SUCCESS', 'SUCCESS'],
    nativeTestExit: [0],
    passed: 12,
    skipped: 1,
    finishTime: FINISH,
    buildUrl: 'https://console.cloud.google.com/cloud-build/builds;region=us-central1/' + id + '?project=github-work-test-lab',
    ...updates,
  };
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prpulse-lab-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dbPath = path.join(root, 'prpulse.db');
  const write = async (relative, value) => {
    const file = path.join(root, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(value), 'utf8');
  };
  const pin = request('widget-42-linux');
  const focused = request('widget-42-focused', ['node', '--test', 'test/cli.test.js']);
  await write('queue.json', {
    schemaVersion: 1,
    jobs: [pin, focused].map(({ requestId }) => ({ requestId, pr: PR })),
  });
  for (const p of [pin, focused]) await write('requests/' + p.requestId + '.json', p);
  async function cli(...args) {
    let stdout = '';
    let stderr = '';
    const output = { stdout: { write: (s) => { stdout += s; } }, stderr: { write: (s) => { stderr += s; } } };
    const exit = await runCli([...args, '--db', dbPath], output);
    return { exit, stdout, stderr };
  }
  function syncHead(head) {
    const db = openDatabase(dbPath);
    try {
      replaceOpenPrs(db, [
        {
          id: 'Upstream/Widget#42', repo: 'Upstream/Widget', number: 42,
          title: 'Scoped checks', url: PR, priority: 3, classification: 'CI_RED',
          headOid: head, raw: { headOid: head },
        },
        {
          id: 'fork/widget#42', repo: 'fork/widget', number: 42,
          title: 'Different PR', url: 'https://github.com/fork/widget/pull/42',
          priority: 3, classification: 'CI_RED', headOid: head, raw: { headOid: head },
        },
      ], {});
    } finally {
      db.close();
    }
  }
  const add = async (run, data, sidecar) => {
    await write('runs/' + run + '/terminal-result.json', data);
    if (sidecar) await write('runs/' + run + '/request-ready.json', sidecar);
  };
  const ingest = (...runs) => cli('lab-import', '--lab-dir', root, '--json', ...runs);
  const briefs = async (target = 'upstream/widget#42') => {
    const out = await cli('brief', target, '--json');
    assert.equal(out.exit, 0, out.stderr);
    return JSON.parse(out.stdout);
  };
  return { pin, focused, add, ingest, syncHead, briefs, cli, write, dbPath };
}


it('reads the verified build store without a PR sync and leaves the database unchanged', async (t) => {
  const lab = await fixture(t);
  assert.match((await lab.cli('lab-list')).stderr, /Usage:/);
  assert.match((await lab.cli('lab-list', 'unexpected', '--json')).stderr, /Usage:/);
  const missing = await lab.cli('lab-list', '--json');
  assert.equal(missing.exit, 1);
  await assert.rejects(fs.stat(lab.dbPath), { code: 'ENOENT' });

  await lab.add('first-run', receipt(lab.pin));
  const imported = await lab.ingest('first-run');
  assert.equal(imported.exit, 0, imported.stderr);
  const before = await fs.readFile(lab.dbPath);
  const result = await lab.cli('lab-list', '--json');
  assert.equal(result.exit, 0, result.stderr);
  const rows = JSON.parse(result.stdout);
  assert.deepEqual(rows.map(({ repo, number, commit, buildId }) => [repo, number, commit, buildId]), [
    ['upstream/widget', 42, HEAD, BUILD],
  ]);
  assert.deepEqual(await fs.readFile(lab.dbPath), before);
});

it('exports the configured receipt limit and rejects a partial export', async (t) => {
  const lab = await fixture(t);
  const db = openDatabase(lab.dbPath);
  const insert = db.prepare("INSERT INTO lab_receipts VALUES (?, 'acme/widget', 1, ?, ?, '{}')");
  try {
    db.exec('BEGIN');
    for (let i = 0; i < 10000; i += 1) insert.run(String(i), HEAD, FINISH);
    db.exec('COMMIT');
    const list = await lab.cli('lab-list', '--json');
    assert.equal(list.exit, 0, list.stderr);
    assert.equal(JSON.parse(list.stdout).length, 10000);
    insert.run('more', HEAD, FINISH);
    const overflow = await lab.cli('lab-list', '--json');
    assert.equal(overflow.exit, 1);
    assert.match(overflow.stderr, /limit/);
  } finally {
    db.close();
  }
});

it('joins the exact SHA and upstream PR while preserving GitHub CI state', async (t) => {
  const lab = await fixture(t);
  await lab.add('first-run', receipt(lab.pin), lab.pin);
  const imported = await lab.ingest('first-run');
  assert.equal(imported.exit, 0, imported.stderr);
  assert.deepEqual(JSON.parse(imported.stdout), { imported: 1, unchanged: 0 });
  const again = await lab.ingest('first-run');
  assert.deepEqual(JSON.parse(again.stdout), { imported: 0, unchanged: 1 });

  lab.syncHead(HEAD.toUpperCase());
  const pr = await lab.briefs();
  assert.equal(pr.headOid, HEAD);
  assert.equal(pr.classification, 'CI_RED');
  assert.equal(pr.labReceipts[0].buildId, BUILD);
  assert.equal(pr.labReceipts[0].commit, HEAD);
  assert.equal(pr.labReceipts[0].testedCommit, HEAD);
  assert.equal(pr.labReceipts[0].testStatus, 'PASS');
  assert.deepEqual(pr.labReceipts[0].counts, { passed: 12, failed: null, skipped: 1 });
  assert.deepEqual((await lab.briefs('fork/widget#42')).labReceipts, []);
  const list = await lab.cli('list', '--json');
  assert.equal(JSON.parse(list.stdout).find((r) => r.url === PR).labReceipts[0].buildId, BUILD);
  const table = await lab.cli('list');
  assert.match(table.stdout, /LAB TESTS/);
  assert.match(table.stdout, /Upstream\/Widget\s+CI_RED\s+PASS/);
  assert.match(table.stdout, /fork\/widget\s+CI_RED\s+-/);

  lab.syncHead(NEXT);
  assert.deepEqual((await lab.briefs()).labReceipts, []);
  lab.syncHead(null);
  assert.deepEqual((await lab.briefs()).labReceipts, []);
  lab.syncHead(HEAD);
  assert.equal((await lab.briefs()).labReceipts[0].buildId, BUILD);
});

it('keeps attempts and scopes separate, and reports a setup failure without a test result', async (t) => {
  const lab = await fixture(t);
  const old = receipt(lab.pin);
  delete old.requestId;
  delete old.id;
  delete old.testCommand;
  delete old.stepStatuses;
  delete old.nativeTestExit;
  Object.assign(old, {
    buildId: BUILD,
    buildStatus: 'SUCCESS',
    status: 'VERIFIED',
    finalCommit: HEAD,
    command: lab.pin.testCommand,
    nativeTestExitCode: 0,
    steps: ['source-and-lock-verification', 'locked-dependencies', 'tests-and-finalization']
      .map((id) => ({ id, status: 'SUCCESS' })),
  });
  await lab.add('legacy-run', old, lab.pin);
  await lab.add('retry-run', receipt(lab.pin, RETRY, {
    status: 'FAILURE',
    stepStatuses: ['SUCCESS', 'FAILURE', 'QUEUED'],
    nativeTestExit: [],
    passed: null,
    skipped: null,
    finishTime: '2026-11-24T12:00:00.123456790Z',
  }));
  await lab.add('focused-run', receipt(lab.focused, OTHER));
  assert.equal((await lab.ingest('legacy-run', 'retry-run', 'focused-run')).exit, 0);
  lab.syncHead(HEAD);
  const attempts = (await lab.briefs()).labReceipts;
  assert.deepEqual(attempts.map(({ buildId, latestForScope }) => [buildId, latestForScope]), [
    [RETRY, true], [BUILD, false], [OTHER, true],
  ]);
  assert.equal(attempts[0].failureStage, 'SETUP');
  assert.equal(attempts[0].testStatus, 'UNKNOWN');
  assert.equal(attempts[0].testedCommit, null);
  assert.deepEqual(attempts[0].nativeTestExits, []);
  assert.equal(attempts[0].counts.passed, null);
  assert.deepEqual(attempts[2].scope.namedFiles, ['test/cli.test.js']);
  const text = await lab.cli('brief', 'upstream/widget#42');
  assert.equal(text.exit, 0, text.stderr);
  assert.ok(text.stdout.includes('Synced Head Commit: ' + HEAD));
  assert.match(text.stdout, /\(latest in scope\), build FAILURE, setup, tests UNKNOWN at /);
  assert.match(text.stdout, /build SUCCESS, tests PASS, 12 passed, 1 skipped at /);
  assert.ok(text.stdout.includes(attempts[0].buildUrl));
  assert.ok(text.stdout.includes('[node24, node, test/cli.test.js]'));
  assert.doesNotMatch(text.stdout, /null (?:passed|failed|skipped)/);
});

it('rejects inconsistent pins and rolls back a batch with a conflicting build identity', async (t) => {
  const lab = await fixture(t);
  await lab.add('initial-run', receipt(lab.pin));
  assert.equal((await lab.ingest('initial-run')).exit, 0);
  await lab.add('different-commit', receipt(lab.pin, RETRY, { commit: NEXT }));
  const invalid = await lab.ingest('different-commit');
  assert.equal(invalid.exit, 1);
  assert.match(invalid.stderr, /commit/i);
  await lab.add('new-run', receipt(lab.pin, OTHER));
  await lab.add('conflicting-run', receipt(lab.pin, BUILD, { passed: 99 }));
  const conflict = await lab.ingest('new-run', 'conflicting-run');
  assert.equal(conflict.exit, 1);
  assert.match(conflict.stderr, /conflict/i);
  lab.syncHead(HEAD);
  assert.deepEqual((await lab.briefs()).labReceipts.map(({ buildId }) => buildId), [BUILD]);
});

it('binds an approved correction to the already pinned original build and preserves both attempts', async (t) => {
  const lab = await fixture(t);
  const configSha256 = 'd'.repeat(64);
  const buildUrl = receipt(lab.pin, RETRY).buildUrl;
  const correction = 'runs/corrected-run/';
  await lab.add('initial-run', receipt(lab.pin, BUILD, {
    status: 'FAILURE', stepStatuses: ['SUCCESS', 'FAILURE', 'QUEUED'],
    nativeTestExit: [], passed: null, skipped: null,
  }));
  await lab.write(correction + 'request-APPROVED.json', {
    ...lab.pin, requestId: lab.pin.requestId + '-correction', correction: { previousBuildId: BUILD },
  });
  await lab.write(correction + 'submission-observation.json', { id: RETRY, configSha256, url: buildUrl });
  await lab.write(correction + 'cloud-final-receipt.json', {
    build: {
      id: RETRY, status: 'SUCCESS', logUrl: buildUrl, finishTime: '2026-11-24T12:00:10Z',
      steps: ['source-and-lock-verification', 'locked-dependencies', 'tests-and-finalization']
        .map((id) => ({ id, status: 'SUCCESS' })),
    },
    sourceCommit: HEAD, sourceTree: TREE, testCommand: lab.pin.testCommand,
    testExitCode: 0, testsPassed: 14, dependencyGuard: { status: 'PASS' },
    postflight: { matchingBuilds: 1 }, configSha256,
  });
  const orphan = await lab.ingest('corrected-run');
  assert.equal(orphan.exit, 1);
  assert.match(orphan.stderr, /parent/i);
  const results = await lab.ingest('corrected-run', 'initial-run');
  assert.equal(results.exit, 0, results.stderr);
  lab.syncHead(HEAD);
  const attempts = (await lab.briefs()).labReceipts;
  assert.deepEqual(attempts.map(({ buildId, testStatus }) => [buildId, testStatus]), [
    [RETRY, 'PASS'], [BUILD, 'UNKNOWN'],
  ]);
  assert.equal(attempts[0].previousBuildId, BUILD);
  assert.equal(attempts[0].counts.passed, 14);
  assert.equal(attempts[0].latestForScope, true);
  assert.equal(attempts[1].latestForScope, false);
});
