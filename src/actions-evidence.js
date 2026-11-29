import fs from 'node:fs';
import { readCurrentPrIdentity } from './db.js';
import { commandArgv, completionTime, describeScope, normalizeCommit } from './lab-receipts.js';

// Additive, read-only adapter for supplied GitHub Actions evidence. It never
// writes to SQLite, never contacts GitHub, and is not a second importer: the
// Cloud Build importer (lab-import / lab-list) stays the only one.

const GITHUB_PR = /^https:\/\/github\.com\/([a-z0-9-]+\/[a-z0-9_.-]+)\/pull\/([1-9]\d*)\/?$/i;
const REPO = /^[a-z0-9-]+\/[a-z0-9_.-]+$/i;
const SLUG = /^[a-z0-9][a-z0-9-]{0,119}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._:()-]{0,99}$/;
const EVENT = /^[a-z_]{1,40}$/;
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_RUNS = 100;
const MAX_SUITES = 100;

const CONCLUSIONS = new Set([
  'success', 'failure', 'cancelled', 'skipped', 'timed_out', 'neutral',
  'action_required', 'startup_failure', 'stale',
]);
const STAGE_STATE = {
  success: 'SUCCESS', failure: 'FAILURE', cancelled: 'CANCELLED', skipped: 'SKIPPED', timed_out: 'TIMEOUT',
};
const TOP_KEYS = ['schemaVersion', 'pr', 'head', 'headRepository', 'runs'];
const RUN_KEYS = [
  'runId', 'runAttempt', 'runUrl', 'workflow', 'event', 'status', 'conclusion', 'commit',
  'mergeWitness', 'finishedAt', 'suites',
];
const WITNESS_KEYS = ['mergeCommit', 'parents'];
const SUITE_KEYS = [
  'name', 'profile', 'command', 'selection', 'status', 'conclusion', 'stages',
  'nativeTestExit', 'counts', 'finishedAt',
];
const STAGE_KEYS = ['source', 'setup', 'test'];
const COUNT_KEYS = ['passed', 'failed', 'skipped'];

function fail(message) {
  throw new Error(message);
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Allow only named keys. Unknown keys are refused without echoing their names or values. */
function only(value, allowed, where) {
  if (!isObject(value)) fail('Expected an object for ' + where + '.');
  if (Object.keys(value).some((key) => !allowed.includes(key))) {
    fail('Unsupported field in actions evidence at ' + where + '. Raw logs and extra data are not accepted.');
  }
  return value;
}

function positiveInt(value, where) {
  const number = typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < 1) fail('Invalid ' + where + '.');
  return number;
}

function readInput(file) {
  try {
    const real = fs.realpathSync(file);
    const stat = fs.statSync(real);
    if (!stat.isFile() || stat.size > MAX_JSON_BYTES) throw new Error('invalid file');
    const data = fs.readFileSync(real);
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
    if (!isObject(parsed)) throw new Error('invalid object');
    return parsed;
  } catch {
    throw new Error('Expected a readable actions evidence JSON object at the --input path.');
  }
}

function parseWitness(witness, where) {
  if (witness === undefined) return null;
  only(witness, WITNESS_KEYS, where);
  const mergeCommit = normalizeCommit(witness.mergeCommit);
  const parents = Array.isArray(witness.parents) ? witness.parents.map(normalizeCommit) : null;
  if (!mergeCommit || !parents || parents.length !== 2 || parents.some((p) => !p)) {
    fail('Invalid merge witness at ' + where + '.');
  }
  return { mergeCommit, parents };
}

/** Relate a run to the PR head. Only an exact SHA or a proven merge parent counts. */
function relate(commit, head, witness) {
  if (commit === head) {
    if (witness) fail('A merge witness was supplied for the PR head itself.');
    return { relation: 'EXACT_HEAD', relationReason: 'run commit equals PR head', mergeWitness: null };
  }
  if (!witness) {
    return { relation: 'UNRELATED', relationReason: 'different commit and no merge witness', mergeWitness: null };
  }
  const [first, second] = witness.parents;
  const proven = witness.mergeCommit === commit && first !== second && witness.parents.includes(head);
  if (!proven) {
    return { relation: 'UNRELATED', relationReason: 'merge witness does not prove the head parent of the run commit', mergeWitness: null };
  }
  return {
    relation: 'MERGE_OF_HEAD',
    relationReason: 'witness proves the PR head is a parent of the tested merge commit',
    mergeWitness: { mergeCommit: commit, parents: witness.parents, baseParent: first === head ? second : first },
  };
}

function stageStates(stages, where) {
  only(stages, STAGE_KEYS, where);
  return STAGE_KEYS.map((key) => {
    const value = stages[key];
    if (value === 'unknown') return 'STATUS_UNKNOWN';
    if (typeof value !== 'string' || !(value in STAGE_STATE)) fail('Missing or invalid ' + key + ' stage at ' + where + '.');
    return STAGE_STATE[value];
  });
}

function nativeExits(value) {
  const list = value === undefined || value === null ? [] : Array.isArray(value) ? value : [value];
  if (list.some((code) => !Number.isInteger(code) || code < 0 || code > 255)) {
    fail('Invalid native test exit.');
  }
  return list;
}

function countsOf(value) {
  const counts = { passed: null, failed: null, skipped: null };
  if (value === undefined) return counts;
  only(value, COUNT_KEYS, 'suite counts');
  for (const key of COUNT_KEYS) {
    if (value[key] === undefined || value[key] === null) continue;
    if (!Number.isSafeInteger(value[key]) || value[key] < 0) fail('Invalid native test count.');
    counts[key] = value[key];
  }
  return counts;
}

function suiteOutcome(suite, where) {
  const conclusion = suite.conclusion;
  if (suite.status !== undefined && suite.status !== 'completed') fail('Expected a completed suite at ' + where + '.');
  if (typeof conclusion !== 'string' || !CONCLUSIONS.has(conclusion)) fail('Invalid provider conclusion at ' + where + '.');
  const [source, setup, test] = stageStates(suite.stages, where);
  const exits = nativeExits(suite.nativeTestExit);
  const counts = countsOf(suite.counts);
  const hasNative = exits.length > 0 || Object.values(counts).some((count) => count !== null);

  const allSkipped = [source, setup, test].every((state) => state === 'SKIPPED');
  const testVerified = source === 'SUCCESS' && setup === 'SUCCESS' && test !== 'SKIPPED';
  if ((!testVerified || conclusion === 'skipped') && hasNative) fail('Native test evidence disagrees with the stages at ' + where + '.');
  if (conclusion === 'success' && !(source === 'SUCCESS' && setup === 'SUCCESS' && (test === 'SUCCESS' || test === 'SKIPPED'))) {
    fail('Provider conclusion and stages disagree at ' + where + '.');
  }

  const skipped = conclusion === 'skipped' || allSkipped ||
    (source === 'SUCCESS' && setup === 'SUCCESS' && test === 'SKIPPED');
  let testStatus = 'UNKNOWN';
  if (skipped) testStatus = 'SKIPPED';
  else if (exits.some((code) => code !== 0)) testStatus = 'FAIL';
  else if (conclusion === 'success' && exits.length && !counts.failed) testStatus = 'PASS';

  let failureStage = null;
  if (!skipped && conclusion !== 'success') {
    failureStage = source !== 'SUCCESS' ? 'SOURCE' : setup !== 'SUCCESS' ? 'SETUP' : 'TEST_OR_FINALIZATION';
  }
  return { conclusion, stages: { source, setup, test }, nativeTestExits: exits, counts, testStatus, failureStage, skipped };
}

function parseSuite(run, suite, ctx, where) {
  only(suite, SUITE_KEYS, where);
  if (typeof suite.name !== 'string' || !NAME.test(suite.name)) fail('Invalid suite name at ' + where + '.');
  if (typeof suite.profile !== 'string' || !SLUG.test(suite.profile)) fail('Invalid suite profile at ' + where + '.');
  const command = commandArgv(suite.command);
  const scope = describeScope({ command, profile: suite.profile, scopePins: [command, suite.profile, [], [], []] });
  if (suite.selection !== undefined && !['full', 'selected'].includes(suite.selection)) {
    fail('Invalid suite selection at ' + where + '.');
  }
  if (suite.selection === 'full' && scope.namedFiles.length) fail('A full suite cannot name test files at ' + where + '.');
  const selection = suite.selection === 'full' ? 'full' : 'selected';
  const outcome = suiteOutcome(suite, where);
  const finishedAt = completionTime(suite.finishedAt ?? run.finishedAt);

  const testedCommit = outcome.nativeTestExits.length ? run.commit : null;
  const exactHeadTested = ctx.currentness === 'CURRENT' && run.relation === 'EXACT_HEAD' && testedCommit !== null;
  return {
    provider: 'github-actions',
    id: 'gha-' + run.runId + '-' + run.runAttempt + '-' + suite.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
    repo: ctx.repo,
    number: ctx.number,
    prUrl: ctx.prUrl,
    runId: run.runId,
    runAttempt: run.runAttempt,
    runUrl: run.runUrl,
    workflow: run.workflow,
    event: run.event,
    suite: suite.name,
    // Provider status is kept as reported, apart from the normalized fields below.
    providerStatus: 'completed',
    providerConclusion: outcome.conclusion,
    runConclusion: run.conclusion,
    stages: outcome.stages,
    headCommit: ctx.evidenceHead,
    commit: run.commit,
    testedCommit,
    relation: run.relation,
    relationReason: run.relationReason,
    mergeWitness: run.mergeWitness,
    exactHeadTested,
    testStatus: outcome.testStatus,
    failureStage: outcome.failureStage,
    nativeTestExits: outcome.nativeTestExits,
    counts: outcome.counts,
    passScope: outcome.testStatus === 'PASS' ? (selection === 'full' ? 'FULL_SUITE' : 'SELECTED_ONLY') : null,
    scope: { ...scope, selection },
    overlaps: [],
    latestForScope: false,
    finishedAt,
  };
}

function parseRun(run, ctx, index) {
  const where = 'runs[' + index + ']';
  only(run, RUN_KEYS, where);
  const runId = positiveInt(run.runId, 'run id at ' + where);
  const runAttempt = run.runAttempt === undefined ? 1 : positiveInt(run.runAttempt, 'run attempt at ' + where);
  const urlMatch = typeof run.runUrl === 'string' &&
    run.runUrl.match(/^https:\/\/github\.com\/([a-z0-9-]+\/[a-z0-9_.-]+)\/actions\/runs\/([1-9]\d*)(?:\/attempts\/([1-9]\d*))?$/i);
  const allowedRepos = [ctx.repo, ctx.headRepository].filter(Boolean);
  if (!urlMatch || !allowedRepos.includes(urlMatch[1].toLowerCase()) || Number(urlMatch[2]) !== runId ||
      (urlMatch[3] !== undefined && Number(urlMatch[3]) !== runAttempt)) {
    fail('Run URL does not match the PR repository and run identity at ' + where + '.');
  }
  if (typeof run.workflow !== 'string' || !NAME.test(run.workflow)) fail('Invalid workflow name at ' + where + '.');
  if (typeof run.event !== 'string' || !EVENT.test(run.event)) fail('Invalid event at ' + where + '.');
  if (run.status !== 'completed') fail('Expected a completed run at ' + where + '.');
  if (typeof run.conclusion !== 'string' || !CONCLUSIONS.has(run.conclusion)) fail('Invalid run conclusion at ' + where + '.');
  const commit = normalizeCommit(run.commit);
  if (!commit) fail('Invalid tested commit at ' + where + '.');
  const related = relate(commit, ctx.evidenceHead, parseWitness(run.mergeWitness, where + '.mergeWitness'));
  const finishedAt = completionTime(run.finishedAt);
  if (!Array.isArray(run.suites) || !run.suites.length || run.suites.length > MAX_SUITES) {
    fail('Expected suites at ' + where + '.');
  }
  const base = { ...run, runId, runAttempt, commit, finishedAt, ...related };
  return run.suites.map((suite, i) => parseSuite(base, suite, ctx, where + '.suites[' + i + ']'));
}

function overlapNames(a, b) {
  if (a.scope.fingerprint === b.scope.fingerprint) return false;
  const full = (s) => s.scope.selection === 'full';
  return full(a) || full(b) || a.scope.namedFiles.some((file) => b.scope.namedFiles.includes(file));
}

function annotate(evidence) {
  const sorted = [...evidence].sort((a, b) =>
    a.finishedAt < b.finishedAt ? 1 : a.finishedAt > b.finishedAt ? -1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const seen = new Set();
  for (const item of sorted) {
    const key = item.scope.fingerprint + '|' + item.commit;
    item.latestForScope = item.relation !== 'UNRELATED' && !seen.has(key);
    if (item.relation !== 'UNRELATED') seen.add(key);
    item.overlaps = sorted.filter((other) =>
      other !== item && other.commit === item.commit && overlapNames(item, other)).map((other) => other.id);
  }
  return sorted;
}

/**
 * Adapt supplied GitHub Actions evidence for the current synced PR. Nothing is
 * stored, so Cloud Build receipts and PR data are left untouched.
 */
export function readActionsEvidence(inputPath, dbPath) {
  if (!inputPath) fail('Usage: prpulse actions-evidence --input <file> [--db <path>] [--json]');
  const input = only(readInput(inputPath), TOP_KEYS, 'the evidence file');
  if (input.schemaVersion !== 1) fail('Unsupported actions evidence schema.');
  const target = typeof input.pr === 'string' && input.pr.match(GITHUB_PR);
  if (!target) fail('Expected a canonical GitHub pull request URL in pr.');
  const evidenceHead = normalizeCommit(input.head);
  if (!evidenceHead) fail('Expected a full 40-character head commit.');
  let headRepository = null;
  if (input.headRepository !== undefined) {
    if (typeof input.headRepository !== 'string' || !REPO.test(input.headRepository)) fail('Invalid headRepository.');
    headRepository = input.headRepository.toLowerCase();
  }
  if (!Array.isArray(input.runs) || !input.runs.length || input.runs.length > MAX_RUNS) fail('Expected runs.');

  const current = readCurrentPrIdentity(dbPath, input.pr);
  const repo = target[1].toLowerCase();
  const number = Number(target[2]);
  if (current.repo.toLowerCase() !== repo || current.number !== number) {
    fail('The synced PR does not match the supplied PR URL.');
  }
  const currentness = !current.headOid ? 'UNKNOWN_HEAD' : current.headOid === evidenceHead ? 'CURRENT' : 'STALE';
  const ctx = { repo, number, prUrl: current.url, evidenceHead, headRepository, currentness };

  const evidence = annotate(input.runs.flatMap((run, index) => parseRun(run, ctx, index)));
  if (new Set(evidence.map(({ id }) => id)).size !== evidence.length) fail('Duplicate run, attempt, and suite.');
  return {
    schemaVersion: 1,
    provider: 'github-actions',
    pr: {
      url: current.url, repo, number, evidenceHead, currentHead: current.headOid, currentness,
    },
    exactHeadTested: evidence.some((item) => item.exactHeadTested),
    evidence,
  };
}

export function formatActionsEvidence(result) {
  const lines = [
    'GitHub Actions evidence for ' + result.pr.url + ' (' + result.pr.currentness.toLowerCase().replace('_', ' ') + ')',
    'Exact head tested: ' + (result.exactHeadTested ? 'yes' : 'no'),
  ];
  for (const item of result.evidence) {
    const failure = item.failureStage ? ', ' + item.failureStage.toLowerCase() : '';
    const exits = item.nativeTestExits.length ? 'native exit ' + item.nativeTestExits.join(',') : 'native exit unknown';
    const pass = item.passScope ? ' (' + item.passScope.toLowerCase().replace('_', ' ') + ')' : '';
    lines.push('- ' + item.id + ' [' + item.relation + ', ' + item.commit.slice(0, 12) + '] ' +
      item.providerConclusion + failure + ', tests ' + item.testStatus + pass + ', ' + exits +
      (item.overlaps.length ? ', overlaps ' + item.overlaps.join(' ') : '') + ' (' + item.runUrl + ')');
  }
  return lines.join('\n');
}
