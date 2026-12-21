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
  const otherIssue = { ...issue, id: 'example/widget#18', reproduction: undefined };
  assert.match(report({ issues: [issue, otherIssue] }).next, /Read example\/widget#18/);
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

function inputDirectory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prpulse-catch-up-'));
  const previous = process.cwd();
  process.chdir(dir);
  t.after(() => {
    process.chdir(previous);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

for (const key of ['kind', 'k\\u0069nd']) {
  it('rejects a duplicate ' + key + ' that would erase a hold', async (t) => {
    inputDirectory(t);
    const text = JSON.stringify(demo).replace('"kind":"API_CHANGED"', '"kind":"HOLD","' + key + '":"CURRENT"');
    fs.writeFileSync('input.json', text);
    const result = await cli(['--input', 'input.json', '--json']);
    assert.equal(result.exit, 1);
    assert.equal(result.stdout, '');
    assert.deepEqual(JSON.parse(result.stderr), { schemaVersion: 1, error: {
      code: 'INPUT_ERROR', message: 'Supply a readable UTF-8 JSON file up to 1 MiB under the working directory without links.',
    } });
  });
}

it('scopes duplicate fields to each object, including responses inside arrays', async (t) => {
  inputDirectory(t);
  const responses = [
    { author: 'sam', kind: 'ACKNOWLEDGED', at: '2026-12-09T09:00:00Z' },
    { author: 'sam', kind: 'REQUESTED_UPDATE', at: pr.updatedAt },
  ];
  const text = JSON.stringify({
    ...demo, intent: { ...demo.intent, kind: 'HOLD' },
    prs: [{ ...pr, changedFiles: ['src/}"kind"{.js'], maintainerResponses: responses }],
  });
  fs.writeFileSync('input.json', text);
  const valid = await cli(['--input', 'input.json', '--json']);
  assert.equal(valid.exit, 0, valid.stderr);
  assert.equal(JSON.parse(valid.stdout).decision, 'WAIT');
  fs.writeFileSync('input.json', text.replace('"kind":"ACKNOWLEDGED"', '"\\u006bind":"DECLINED", "kind":"ACKNOWLEDGED"'));
  const invalid = await cli(['--input', 'input.json', '--json']);
  assert.equal(invalid.exit, 1);
  assert.equal(invalid.stdout, '');
  assert.equal(JSON.parse(invalid.stderr).error.code, 'INPUT_ERROR');
});

it('rejects unsafe, malformed or ambiguous snapshots without echoing input or writing files', async (t) => {
  const dir = inputDirectory(t);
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

const target = 'Example/Widget#42';
const page = (...nodes) => ({ nodes, pageInfo: { hasNextPage: false } });

function github(fields = {}) {
  const repository = { nameWithOwner: 'example/widget' };
  const pullRequest = {
    number: pr.number, state: pr.state, updatedAt: pr.updatedAt, headRefOid: pr.headOid, baseRefOid: pr.baseOid,
    mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', isDraft: false, reviewDecision: 'APPROVED',
    commits: { nodes: [{ commit: { oid: pr.headOid, statusCheckRollup: { state: 'SUCCESS' } } }] },
    reviewThreads: page({ isResolved: true }),
    closingIssuesReferences: page(),
    ...fields,
  };
  return { data: { repository: { ...repository, pullRequest } } };
}

async function live(fields) {
  const result = await cli([target, '--json'], async () => JSON.stringify(github(fields)));
  assert.equal(result.exit, 0, result.stderr);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

it('makes one fixed query and highlights a newer comment across repositories without claiming a reproduction', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(demo.asOf) });
  const calls = [];
  const referenced = {
    repository: { nameWithOwner: 'other/project' }, number: 17, state: 'OPEN', updatedAt: issue.updatedAt,
    comments: { nodes: [{ createdAt: issue.commentAt, body: privateData }] }, title: privateData,
  };
  const payload = github({
    body: privateData, title: privateData,
    closingIssuesReferences: page({ ...referenced, number: 9, updatedAt: pr.updatedAt, comments: { nodes: [] } }, referenced),
  });
  const result = await cli([target, '--json'], async (args) => {
    calls.push(args);
    return JSON.stringify(payload);
  });
  assert.equal(result.exit, 0, result.stderr);
  assert.equal(calls.length, 1);
  const [args] = calls;
  assert.deepEqual(args.slice(0, 5), ['api', 'graphql', '--hostname', 'github.com', '-f']);
  assert.deepEqual(args.slice(6), ['-f', 'owner=Example', '-f', 'repo=Widget', '-F', 'number=42']);
  assert.match(args[5], /^query=query CatchUp\(/);
  for (const field of ['headRefOid', 'baseRefOid', 'reviewDecision', 'reviewThreads(first: 50)',
    'statusCheckRollup', 'closingIssuesReferences(first: 10)', 'comments(last: 1)']) assert.ok(args[5].includes(field));
  assert.doesNotMatch(args[5], /mutation|search|body|title|logs|Example|Widget/);
  assert.ok(!result.stdout.includes(privateData));
  const brief = JSON.parse(result.stdout);
  assert.equal(brief.source, 'github');
  assert.equal(brief.id, 'example/widget#42');
  assert.equal(brief.snapshot.asOf, new Date(demo.asOf).toISOString());
  assert.equal(brief.snapshot.prs[0].headOid, pr.headOid);
  assert.equal(brief.snapshot.prs[0].baseOid, pr.baseOid);
  assert.deepEqual(brief.newerIssues, ['other/project#17']);
  assert.match(brief.outside, /other\/project#17 OPEN new comment/);
  assert.equal(brief.decision, 'UNKNOWN');
  assert.match(brief.next, /Read other\/project#17/);
  assert.deepEqual(buildCatchUp(brief.snapshot, 'input'), { ...brief, source: 'input' });
  brief.snapshot.issues[1].reproduction = true;
  assert.equal(buildCatchUp(brief.snapshot, 'input').decision, 'CONTINUE');
});

it('does not upgrade missing or truncated GitHub evidence, mismatched checks or a quiet PR to ready', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(demo.asOf) });
  const partial = { nodes: [], pageInfo: { hasNextPage: true } };
  for (const change of [
    { reviewThreads: partial }, { reviewThreads: page({}) }, { reviewDecision: undefined }, { reviewDecision: null },
    { reviewThreads: page({ isResolved: false, isOutdated: true }) },
    { closingIssuesReferences: partial }, { closingIssuesReferences: null }, { commits: { nodes: [] } },
    { commits: { nodes: [{ commit: { oid: pr.headOid, statusCheckRollup: null } }] } },
    { isDraft: undefined }, { mergeStateStatus: 'BEHIND' }, { mergeable: 'UNKNOWN' },
  ]) assert.equal((await live(change)).decision, 'UNKNOWN', JSON.stringify(change));
  const stale = await live({ commits: { nodes: [{ commit: { oid: other, statusCheckRollup: { state: 'FAILURE' } } }] } });
  assert.equal(stale.ciState, 'STALE');
  assert.equal(stale.decision, 'UNKNOWN');
  assert.equal((await live({ reviewThreads: page({ isResolved: false, isOutdated: false }) })).decision, 'REVISE');
  assert.equal((await live({ reviewDecision: 'CHANGES_REQUESTED' })).decision, 'REVISE');
  assert.equal((await live({ reviewDecision: 'REVIEW_REQUIRED' })).decision, 'WAIT');
  assert.equal((await live({ isDraft: true })).decision, 'WAIT');
  assert.equal((await live({ state: 'MERGED' })).decision, 'ALREADY_HANDLED');
});

it('rejects unsafe targets and mixed modes before any GitHub call', async () => {
  let calls = 0;
  for (const args of [
    [], ['42'], ['https://github.com/example/widget/pull/42'], ['a/b#0'], ['a/b#01'], ['a/b#2147483648'],
    ['-f'], ['@secrets/repo#1'], ['a/..#1'], ['x/y/z#1'], ['a/b#1\n'], ['a/b#1&cmd'], ['a/$HOME#4'],
    ['a-/' + privateData + '#9'], [target, target], [target, '--demo'], [target, '--input', file], ['--input'],
    [target, '--db', privateData], [target, '--simulate', 'merge'], [target, '--json'], ['--' + privateData],
    ['--demo', '--demo'], ['--demo', '--input', file],
  ]) {
    const result = await cli([...args, '--json'], async () => { calls++; });
    assert.equal(result.exit, 1, JSON.stringify(args));
    assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr).error.code, 'USAGE');
    assert.ok(!result.stderr.includes(privateData));
  }
  assert.equal(calls, 0);
});

it('fails closed on gh errors, wrong identity, corrupt responses and untrusted values without dumping them', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(demo.asOf) });
  const wrongRepo = github();
  wrongRepo.data.repository.nameWithOwner = 'other/widget';
  for (const value of [
    new Error('gh stderr ' + privateData), privateData, JSON.stringify(github()) + ' '.repeat(1024 * 1024),
    { ...github(), errors: [{ message: privateData }] }, { data: { repository: null } }, wrongRepo,
    github({ number: 43 }), github({ state: 'OPEN\n' + privateData }), github({ headRefOid: 'a'.repeat(12) }),
    github({ baseRefOid: null }), github({ updatedAt: '2026-02-31T00:00:00Z' }), github({ reviewDecision: privateData }),
    github({ closingIssuesReferences: page({ repository: { nameWithOwner: privateData }, number: 1, comments: { nodes: [] } }) }),
  ]) {
    const result = await cli([target, '--json'], async () => {
      if (value instanceof Error) throw value;
      return typeof value === 'string' ? value : JSON.stringify(value);
    });
    assert.equal(result.exit, 1);
    assert.equal(result.stdout, '');
    assert.ok(!result.stderr.includes(privateData));
    assert.equal(JSON.parse(result.stderr).error.code, value instanceof Error ? 'GITHUB_READ' : 'GITHUB_RESPONSE');
  }
});
