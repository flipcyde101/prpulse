import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { runCli } from '../src/cli.js';

const example = new URL('../examples/recovery.json', import.meta.url);
const demo = JSON.parse(fs.readFileSync(example, 'utf8'));
const conflict = demo.prs.find((pr) => pr.number === 42);

async function cli(...args) {
  let stdout = '';
  let stderr = '';
  const unexpected = () => assert.fail('Unexpected network or checkout scan');
  const exit = await runCli(args, {
    stdout: { write: (s) => { stdout += s; } }, stderr: { write: (s) => { stderr += s; } },
    execGh: unexpected, execGit: unexpected,
  });
  return { exit, stdout, stderr };
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prpulse-offline-'));
  const previous = process.cwd();
  process.chdir(dir);
  t.after(() => {
    process.chdir(previous);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, 'input.json');
  async function run(snapshot, ...flags) {
    const data = typeof snapshot === 'string' ? snapshot : JSON.stringify(snapshot);
    fs.writeFileSync(file, data);
    const result = await cli('recovery', '--input', file, '--json', ...flags);
    assert.equal(fs.readFileSync(file, 'utf8'), data);
    return result;
  }
  async function queue(prs, verification = demo.verification) {
    const result = await run({ ...demo, prs, verification });
    assert.equal(result.exit, 0, result.stderr);
    return JSON.parse(result.stdout).queue;
  }
  return { dir, run, queue };
}

it('discovers recovery and gives identical bundled, supplied and shuffled snapshots the same report', async (t) => {
  const { run } = fixture(t);
  const help = await cli('--help');
  assert.match(help.stdout, /prpulse recovery --input/);
  assert.match(help.stdout, /--simulate <mode>/);
  const human = await cli('recovery', '--demo');
  assert.equal(human.exit, 0, human.stderr);
  assert.match(human.stdout, /1\. example\/widget#42\s+RECOVERABLE_CONFLICT/);
  assert.match(human.stdout, /Full fallback \(full\)/);
  assert.match(human.stdout, /Human approval/);
  const result = await cli('recovery', '--demo', '--json');
  assert.equal(result.exit, 0, result.stderr);
  const shuffled = structuredClone(demo);
  shuffled.prs.reverse();
  shuffled.prs.find((p) => p.number === 42).maintainerResponses.reverse();
  shuffled.verification[0].suites.reverse();
  assert.equal((await run(shuffled)).stdout, result.stdout);
  const { queue, schemaVersion, mode } = JSON.parse(result.stdout);
  assert.equal(schemaVersion, 1);
  assert.equal(mode, 'snapshot');
  assert.deepEqual(queue.map((r) => r.status), ['RECOVERABLE_CONFLICT', 'OVERLAP_UNCERTAIN', 'LANDED', 'SUPERSEDED']);
  assert.deepEqual(queue.map((r) => r.rank), [1, 2, 3, 4]);
  assert.deepEqual(queue[1].evidence.overlapFiles, ['src/cache.js']);
  assert.equal(queue[0].evidence.latestResponse.author, 'sam');
  assert.equal(queue[0].simulation, null);
  assert.equal(queue[3].evidence.supersededBy, 'e'.repeat(40));
  assert.ok(queue.slice(1).every((r) => r.job === null));
  assert.doesNotMatch(result.stdout, /probability|confidence|%/i);
});

it('confines snapshots to the working directory, including absolute paths and directory links', async (t) => {
  const { dir } = fixture(t);
  const workspace = path.join(dir, 'work');
  const other = path.join(dir, 'work-other');
  fs.mkdirSync(workspace);
  fs.mkdirSync(other);
  const outside = path.join(other, 'snapshot.json');
  fs.copyFileSync(example, outside);
  fs.symlinkSync(other, path.join(workspace, 'linked'), 'junction');
  process.chdir(workspace);
  fs.copyFileSync(example, 'snapshot.json');
  const listings = t.mock.method(fs, 'readdirSync');
  for (const file of [outside, '../work-other/snapshot.json', 'bad\nname/../snapshot.json', 'linked/snapshot.json']) {
    const result = await cli('recovery', '--input', file, '--json');
    assert.equal(result.exit, 1, file);
    assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr).error.code, 'INPUT_ERROR');
    if (file !== 'linked/snapshot.json') assert.equal(listings.mock.callCount(), 0, 'reject before directory access');
  }
  const retry = await cli('recovery', '--input', './snapshot.json', '--json');
  assert.equal(retry.exit, 0, retry.stderr);
  assert.equal(JSON.parse(retry.stdout).queue.length, demo.prs.length);
});

it('orders by maintainer request, review, response time, activity and stable PR identity', async (t) => {
  const { queue } = fixture(t);
  const make = (number, updates) => ({ ...conflict, number, maintainerResponses: [], ...updates });
  const items = [
    make(70, { reviewDecision: 'APPROVED' }),
    make(77, { updatedAt: '2026-12-10T09:00:00Z' }),
    make(33), make(2), make(1, { repo: 'other/widget' }),
    make(5, { maintainerResponses: conflict.maintainerResponses, reviewDecision: 'NONE' }),
    make(9, { maintainerResponses: [{ author: 'alex', kind: 'REQUESTED_UPDATE', at: '2026-12-12T11:00:00Z' }] }),
    make(8, { maintainerResponses: conflict.maintainerResponses }),
  ];
  const sorted = await queue(items);
  assert.deepEqual(sorted.map((p) => p.number), [8, 9, 5, 2, 33, 1, 77, 70]);
  assert.deepEqual(sorted[0].priority, { tier: 1, response: 1, review: 1 });
  assert.deepEqual(await queue(items.reverse()), sorted);
  assert.deepEqual(await queue([]), []);
});

it('keeps repair names isolated by repository, PR and both pins and chooses the narrowest covering suite', async (t) => {
  const { queue } = fixture(t);
  const rows = await queue([conflict, { ...conflict, repo: 'other/widget' }, { ...conflict, number: 43 }]);
  for (const pin of ['headOid', 'baseOid']) {
    rows.push(...await queue([{ ...conflict, [pin]: '1'.repeat(40) }]));
  }
  assert.equal(new Set(rows.map((r) => r.job.workspace)).size, rows.length);
  assert.equal(new Set(rows.map((r) => r.job.branch)).size, rows.length);
  const { job } = rows[0];
  assert.equal(job.state, 'AWAITING_APPROVAL');
  assert.equal(job.headOid, conflict.headOid);
  assert.equal(job.baseOid, conflict.baseOid);
  assert.match(job.isolation, /Stop on any collision/);
  assert.match(job.approvals.join(' '), /Push.*separate approval/);
  assert.equal(job.verification.selection, 'TARGETED');
  assert.equal(job.verification.primary.id, 'parser');
  assert.deepEqual(job.verification.fallback.command, ['node', '--test']);
  assert.equal(rows.find((r) => r.repo === 'other/widget').job.verification.selection, 'MANUAL');
  const [full] = await queue([{ ...conflict, conflictFiles: ['renamed.js'] }]);
  assert.equal(full.job.verification.selection, 'FULL');
  assert.equal(full.job.verification.primary.id, 'full');
});

it('requires positive evidence for a repair and never treats a path match as supersession', async (t) => {
  const { queue } = fixture(t);
  const clear = { ...conflict, conflictFiles: [], mergeable: 'MERGEABLE', upstreamFiles: [] };
  const variants = [
    [clear, 'REWORK'],
    [{ ...clear, upstreamFiles: ['src/parser.js'] }, 'OVERLAP_UNCERTAIN'],
    [{ ...clear, upstreamFiles: undefined }, 'NEEDS_EVIDENCE'],
    [{ ...clear, changedFiles: undefined }, 'NEEDS_EVIDENCE'],
    [{ ...clear, changedFiles: [] }, 'NO_CHANGES'],
    [{ ...clear, baseOid: clear.headOid }, 'LANDED'],
    [{ ...conflict, state: 'CLOSED' }, 'CLOSED'],
    [{ ...conflict, maintainerResponses: [...conflict.maintainerResponses,
      { author: 'sam', kind: 'DECLINED', at: clear.updatedAt }] }, 'DECLINED'],
    [{ ...clear, maintainerResponses: [], reviewDecision: 'APPROVED' }, 'CLEAN'],
  ];
  const rows = await queue(variants.map(([data], i) => ({ ...data, number: i + 1 })));
  for (const row of rows) {
    assert.equal(row.status, variants[row.number - 1][1]);
    assert.equal(Boolean(row.job), row.status === 'REWORK');
  }
});

it('prints the complete usage error only on stderr when recovery has no input', () => {
  const bin = path.resolve(import.meta.dirname, '../bin/prpulse.js');
  const result = spawnSync(process.execPath, [bin, 'recovery'], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr,
    'Error [USAGE]: Use recovery --demo or recovery --input <file> [--simulate merge|rebase --repo <dir>] [--json].\n');
});

it('refuses ambiguous options, implicit local access and cross-repository simulation', async (t) => {
  const { run, dir } = fixture(t);
  for (const options of [
    [], ['--demo', '--input', 'file'], ['--demo', '--repo', dir], ['--input', 'file', '--simulate', 'merge'],
    ['--demo', '--simulate', 'merge', '--repo', dir], ['--input', 'file', '--simulate', 'pull', '--repo', dir],
    ['--demo', '--demo'], ['--demo', '--db', 'file'], ['--demo', 'extra'], ['--typo'],
  ]) {
    const result = await cli('recovery', ...options, '--json');
    assert.equal(result.exit, 1);
    assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr).error.code, 'USAGE');
  }
  const multi = { ...demo, prs: [conflict, { ...conflict, repo: 'other/widget' }] };
  const refused = await run(multi, '--simulate', 'merge', '--repo', dir);
  assert.equal(JSON.parse(refused.stderr).error.code, 'INVALID_SIMULATION');
  const invalidRepo = await run(demo, '--simulate', 'merge', '--repo', dir);
  assert.equal(JSON.parse(invalidRepo.stderr).error.code, 'INVALID_REPO');
  // The bare repository layout needs both a regular HEAD and an objects directory.
  for (const type of ['directory', 'file']) {
    const repo = path.join(dir, 'both-' + type);
    fs.mkdirSync(repo);
    for (const name of ['HEAD', 'objects']) {
      const file = path.join(repo, name);
      if (type === 'directory') fs.mkdirSync(file);
      else fs.writeFileSync(file, '');
    }
    const malformed = await run(demo, '--simulate', 'merge', '--repo', repo);
    assert.equal(malformed.exit, 1);
    assert.equal(JSON.parse(malformed.stderr).error.code, 'INVALID_REPO');
  }
  const retry = await run(demo);
  assert.equal(retry.exit, 0, retry.stderr);
});

it('rejects malformed or untrusted fields without echoing their values or running supplied argv', async (t) => {
  const { run, dir, queue } = fixture(t);
  for (const data of [
    '{invalid', ' '.repeat(1024 * 1024 + 1), { ...demo, schemaVersion: 2 },
    { ...demo, prs: [conflict, { ...conflict, repo: 'EXAMPLE/Widget' }] },
    { ...demo, verification: [{ ...demo.verification[0], fallback: { id: 'full', command: 'bad-private-data' } }] },
    ...[
      { headOid: '--bad-private-data' }, { baseOid: 'a'.repeat(39) }, { baseOid: '0'.repeat(40) },
      { changedFiles: ['../bad-private-data'] }, { upstreamFiles: ['C:/bad-private-data'] },
      { localPath: 'bad-private-data' }, { repo: 'bad-private-data/..' }, { updatedAt: '2026-02-30T12:00:00Z' },
      { updatedAt: '2027-01-01T00:00:00Z' }, { reviewDecision: 'bad-private-data' },
      { maintainerResponses: [{ author: 'x', kind: 'ACKNOWLEDGED', at: demo.asOf }] },
      { mergeable: 'MERGEABLE' },
    ].map((updates) => ({ ...demo, prs: [{ ...conflict, ...updates }] })),
  ]) {
    const result = await run(data);
    assert.equal(result.exit, 1);
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /bad-private-data/);
    assert.match(JSON.parse(result.stderr).error.code, /^INPUT_ERROR$|^INVALID_SNAPSHOT$/);
  }
  const marker = path.join(dir, 'never-run');
  const profile = structuredClone(demo.verification);
  const command = [process.execPath, '-e', 'require("node:fs").writeFileSync(process.argv[1], "marker")', marker];
  profile[0].suites[1].command = command;
  const [item] = await queue([conflict], profile);
  assert.deepEqual(item.job.verification.primary.command, command);
  assert.equal(fs.existsSync(marker), false);
});
