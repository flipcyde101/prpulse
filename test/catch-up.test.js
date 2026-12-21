import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { buildCatchUp } from '../src/catch-up/index.js';
import { runCli } from '../src/cli.js';

const file = path.resolve(import.meta.dirname, '../src/catch-up/demo.json');
const demo = JSON.parse(fs.readFileSync(file, 'utf8'));
const [pr] = demo.prs;
const [issue] = demo.issues;
const other = 'b'.repeat(40);
const privateData = 'private-text-must-not-leak';

async function cli(args, execGh) {
  let stdout = '';
  let stderr = '';
  const unexpected = () => assert.fail('Unexpected external call');
  const exit = await runCli(['catch-up', ...args], {
    stdout: { write: (s) => { stdout += s; } }, stderr: { write: (s) => { stderr += s; } },
    execGh: execGh ?? unexpected, execGit: unexpected,
  });
  return { exit, stdout, stderr };
}

function report(fields = {}, changes = {}) {
  return buildCatchUp({ ...demo, issues: [], intent: undefined, ...fields, prs: [{ ...pr, ...changes }] }, 'input');
}

it('gives four actionable lines and the same reusable evidence offline with no checkout or cache', async () => {
  const text = await cli(['--demo']);
  assert.equal(text.exit, 0, text.stderr);
  assert.deepEqual(text.stdout.trimEnd().split('\n'), [
    'REVISE  example/widget#42 | The API changed. Rebasing alone cannot address it.',
    'Outside  example/widget#17 OPEN new reproduction 2026-12-20T11:00:00Z | after PR activity 2026-12-10T09:00:00Z',
    'Proof  demo 2026-12-20T12:00:00Z | OPEN CLEAN | head cccccccccccc base aaaaaaaaaaaa | CI SUCCESS | review APPROVED (0 unresolved)',
    'Gap  The old approach needs review. | Next  Compare the proposed fix with the current API.',
  ]);
  const fromFile = await cli(['--input', file, '--json']);
  assert.equal(fromFile.exit, 0, fromFile.stderr);
  const result = JSON.parse(fromFile.stdout);
  assert.deepEqual(result, { ...JSON.parse((await cli(['--demo', '--json'])).stdout), source: 'input' });
  assert.equal(result.schemaVersion, 1);
  assert.deepEqual(result.snapshot, demo);
  assert.equal(result.intentStatus, 'CURRENT');
  assert.deepEqual(result.newerIssues, ['example/widget#17']);
  assert.doesNotMatch(fromFile.stdout, /"job"|"queue"|"simulation"/);
});

it('separates fresh scope evidence from competing work, replacement claims and release proof', () => {
  const intent = (kind, extra) => ({ intent: { ...demo.intent, kind, ...extra } });
  assert.equal(report(intent('DESIGN_CHANGED')).decision, 'REVISE');
  for (const kind of ['HOLD', 'DECLINED']) assert.equal(report(intent(kind)).decision, 'WAIT');
  const competing = intent('COMPETING_OPEN', { otherPr: 'example/widget#45' });
  assert.equal(report(competing).decision, 'WAIT');
  assert.match(report(competing).why, /#45.*open/);
  const replacement = { supersededBy: other };
  assert.equal(report({}, replacement).decision, 'UNKNOWN');
  assert.equal(report(competing, replacement).decision, 'UNKNOWN');
  assert.equal(report({}, { state: 'CLOSED' }).decision, 'WAIT');
  for (const result of [report(intent('VERIFIED_REPLACEMENT'), replacement),
    report({}, { state: 'MERGED' }), report({}, { baseOid: pr.headOid })]) {
    assert.equal(result.decision, 'ALREADY_HANDLED');
    assert.equal(result.shipped, 'UNKNOWN');
    assert.match(result.gap, /unverified/);
  }
});

it('checks both pins and later PR or linked issue activity before accepting intent', () => {
  for (const changes of [{ headOid: other }, { baseOid: other }, { checkedAt: pr.updatedAt },
    { checkedAt: '2026-12-01T00:00:00Z' }]) {
    const result = report({ issues: [issue], intent: { ...demo.intent, ...changes, kind: 'VERIFIED_REPLACEMENT' } },
      { supersededBy: other });
    assert.equal(result.intentStatus, 'STALE');
    assert.equal(result.decision, 'UNKNOWN');
  }
  const mismatched = report({ ci: { headOid: other, state: 'FAILURE' } });
  assert.equal(mismatched.ciState, 'STALE');
  assert.equal(mismatched.decision, 'UNKNOWN');
});

it('uses positive evidence and never equates quiet, overlap or a clean merge with resolution', () => {
  assert.equal(report().decision, 'CONTINUE');
  assert.equal(report({ issues: [issue] }, { reviewDecision: 'NONE' }).decision, 'CONTINUE');
  assert.equal(report({ issues: [{ ...issue, reproduction: undefined }] }).decision, 'UNKNOWN');
  for (const field of ['issues', 'unresolvedThreads', 'ci', 'isDraft', 'mergeStateStatus']) {
    assert.equal(report({ [field]: undefined }).decision, 'UNKNOWN', field);
  }
  for (const fields of [{ reviewDecision: 'NONE' }, { reviewDecision: undefined }, { mergeable: 'UNKNOWN' },
    { changedFiles: ['parser.js'], upstreamFiles: ['parser.js'] }, { changedFiles: [] }]) {
    assert.equal(report({}, fields).decision, 'UNKNOWN');
  }
  const response = { author: 'sam', at: pr.updatedAt };
  assert.equal(report({}, { maintainerResponses: [{ ...response, kind: 'DECLINED' }] }).decision, 'WAIT');
  assert.equal(report({}, { maintainerResponses: [{ ...response, kind: 'REQUESTED_UPDATE' }] }).decision, 'REVISE');
  assert.equal(report({ unresolvedThreads: 1 }).decision, 'REVISE');
  assert.equal(report({ ci: { ...demo.ci, state: 'PENDING' } }).decision, 'WAIT');
  assert.equal(report({ ci: { ...demo.ci, state: 'FAILURE' } }).decision, 'REVISE');
});

it('rejects unsafe, malformed or ambiguous snapshots without echoing input or writing files', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prpulse-catch-up-'));
  const previous = process.cwd();
  process.chdir(dir);
  t.after(() => {
    process.chdir(previous);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const response = { author: 'sam', at: pr.updatedAt, kind: 'DECLINED' };
  for (const data of [
    '{' + privateData, ' '.repeat(1024 * 1024 + 1), Buffer.from([0xff]), null,
    { ...demo, schemaVersion: 2 }, { ...demo, prs: [pr, pr] }, { ...demo, verification: [] },
    { ...demo, prs: [{ ...pr, maintainerResponses: [response, { ...response, kind: 'ACKNOWLEDGED' }] }] },
    { ...demo, ci: { ...demo.ci, logs: privateData } }, { ...demo, unresolvedThreads: -1 },
    { ...demo, issues: [issue, { ...issue, id: issue.id.toUpperCase() }] },
    { ...demo, issues: [{ ...issue, commentAt: demo.asOf }] }, { ...demo, issues: [{ ...issue, body: privateData }] },
    { ...demo, intent: { ...demo.intent, kind: 'VERIFIED_REPLACEMENT' } },
    { ...demo, intent: { ...demo.intent, kind: 'COMPETING_OPEN', otherPr: 'example/widget#42' } },
    { ...demo, intent: { ...demo.intent, kind: privateData } },
  ]) {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(typeof data === 'string' ? data : JSON.stringify(data));
    fs.writeFileSync('input.json', bytes);
    const result = await cli(['--input', 'input.json', '--json']);
    assert.equal(result.exit, 1);
    assert.equal(result.stdout, '');
    assert.ok(!result.stderr.includes(privateData));
    assert.match(JSON.parse(result.stderr).error.code, /^(INPUT_ERROR|INVALID_SNAPSHOT)$/);
    assert.deepEqual(fs.readFileSync('input.json'), bytes);
  }
  assert.equal(JSON.parse((await cli(['--input', file, '--json'])).stderr).error.code, 'INPUT_ERROR');
  assert.deepEqual(fs.readdirSync(dir), ['input.json']);
});
