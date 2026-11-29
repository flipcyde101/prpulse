import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const LAB_PROJECT = 'github-work-test-lab';
const LAB_PROJECT_NUMBER = '311717702722';
const LAB_REGION = 'us-central1';
const BUILD_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const SLUG = /^[a-z0-9][a-z0-9-]{0,119}$/;
const GITHUB_PR = /^https:\/\/github\.com\/([a-z0-9-]+\/[a-z0-9_.-]+)\/pull\/([1-9]\d*)\/?$/i;
const GITHUB_REPO = /^https:\/\/github\.com\/[a-z0-9-]+\/[a-z0-9_.-]+$/i;
const TERMINAL = new Set(['SUCCESS', 'FAILURE', 'INTERNAL_ERROR', 'TIMEOUT', 'CANCELLED', 'EXPIRED']);
const STEP_IDS = ['source-and-lock-verification', 'locked-dependencies', 'tests-and-finalization'];
const FAILURE_STAGES = ['SOURCE', 'SETUP', 'TEST_OR_FINALIZATION'];
const STEP_STATES = new Set([...TERMINAL, 'STATUS_UNKNOWN', 'PENDING', 'QUEUED', 'WORKING', 'SKIPPED']);
const MAX_JSON_BYTES = 1024 * 1024;

export function normalizeCommit(value) {
  return typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value)
    ? value.toLowerCase() : null;
}

function readJson(root, relative, optional = false) {
  try {
    const file = fs.realpathSync(path.join(root, relative));
    const withinRoot = path.relative(root, file);
    if (!withinRoot || path.isAbsolute(withinRoot) || withinRoot === '..' ||
        withinRoot.startsWith('..' + path.sep)) {
      throw new Error('outside lab');
    }
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_JSON_BYTES) throw new Error('invalid file');
    const data = fs.readFileSync(file);
    if (data.length > MAX_JSON_BYTES) throw new Error('invalid size');
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid object');
    return parsed;
  } catch (err) {
    if (optional && err.code === 'ENOENT') return null;
    throw new Error('Expected a readable lab JSON object at ' + relative + '.');
  }
}

export function commandArgv(argv) {
  if (!Array.isArray(argv) || !argv.length || argv.some(
    (arg) => typeof arg !== 'string' || !arg.trim() || /[\x00-\x1f\x7f]/.test(arg)
  )) throw new Error('Expected a nonempty test command argv.');
  return argv;
}

function dependencies(request) {
  const files = request.dependencyFiles ?? {};
  if (typeof files !== 'object' || Array.isArray(files)) throw new Error('Invalid dependency pins.');
  return Object.entries(files).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}

function requestPin(request, id) {
  const commit = normalizeCommit(request.commit);
  const tree = normalizeCommit(request.tree);
  if (request.schemaVersion !== 1 || request.requestId !== id || !commit || !tree ||
      typeof request.repository !== 'string' || !GITHUB_REPO.test(request.repository) ||
      typeof request.profile !== 'string' || !SLUG.test(request.profile)) {
    throw new Error('Invalid pinned lab request identity, commit, tree, or profile.');
  }
  const command = commandArgv(request.testCommand);
  const scopePins = [command, request.profile, request.extras ?? [], request.groups ?? [], dependencies(request)];
  return { commit, tree, repository: request.repository.toLowerCase(), profile: request.profile, command, scopePins };
}

function sha256(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function describeScope(pin) {
  const [executable, ...args] = pin.command;
  const name = path.posix.basename(executable);
  const runner = ['npm', 'node', 'vitest', 'python', 'python3', 'pytest'].includes(name) ? name : null;
  const namedFiles = args.filter((arg) =>
    /^(?:[a-z0-9_-][a-z0-9_.-]*\/)*[a-z0-9_-][a-z0-9_.-]*\.(?:[cm]?js|jsx|tsx?|py)$/i.test(arg)
  );
  return {
    profile: pin.profile,
    runner,
    namedFiles,
    commandSha256: sha256(pin.command),
    fingerprint: sha256(pin.scopePins),
  };
}

function buildIdentity(result) {
  const candidates = [result.buildId, result.id].filter((value) => value !== undefined);
  if (!candidates.length || candidates.some((id) => typeof id !== 'string' || !BUILD_ID.test(id))) {
    throw new Error('Invalid Cloud Build ID.');
  }
  const buildId = candidates[0].toLowerCase();
  if (candidates.some((id) => id.toLowerCase() !== buildId)) throw new Error('Conflicting Cloud Build IDs.');
  const buildUrl = 'https://console.cloud.google.com/cloud-build/builds;region=' + LAB_REGION + '/' + buildId;
  if (![LAB_PROJECT, LAB_PROJECT_NUMBER, undefined].includes(result.project) ||
      ![LAB_REGION, undefined].includes(result.region) ||
      ![buildUrl + '?project=' + LAB_PROJECT, buildUrl + '?project=' + LAB_PROJECT_NUMBER].includes(result.buildUrl)) {
    throw new Error('Cloud Build URL or project does not match the lab build ID.');
  }
  return { buildId, buildUrl: buildUrl + '?project=' + LAB_PROJECT };
}

export function completionTime(value) {
  const parts = typeof value === 'string' && value.match(/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/);
  const millis = parts ? Date.parse(value) : NaN;
  if (!Number.isFinite(millis) || new Date(millis).toISOString().slice(0, 19) !== parts[1]) {
    throw new Error('Invalid Cloud Build completion time.');
  }
  return parts[1] + '.' + (parts[2] ?? '').padEnd(9, '0') + 'Z';
}

function stages(result) {
  const named = Array.isArray(result.steps) ? STEP_IDS.map((id) => {
    const matching = result.steps.filter((step) => step?.id === id);
    return matching.length === 1 ? matching[0].status : undefined;
  }) : undefined;
  const statuses = result.stepStatuses ?? named;
  if (!Array.isArray(statuses) || statuses.length !== STEP_IDS.length ||
      statuses.some((state) => !STEP_STATES.has(state)) ||
      (named && named.some((state, index) => state !== statuses[index]))) {
    throw new Error('Missing or invalid source, setup, or test stage status.');
  }
  return statuses;
}

function nativeExits(result) {
  const singular = result.nativeTestExitCode == null ? [] : [result.nativeTestExitCode];
  const exits = result.nativeTestExit ?? singular;
  if (!Array.isArray(exits) || exits.some((code) => !Number.isInteger(code) || code < 0 || code > 255) ||
      (singular.length && (exits.length !== 1 || singular[0] !== exits[0]))) {
    throw new Error('Invalid or conflicting native test exits.');
  }
  return exits;
}

function testOutcome(result) {
  const buildStatus = result.buildStatus ?? result.status;
  if (!TERMINAL.has(buildStatus) ||
      (result.buildStatus !== undefined && result.status !== undefined &&
       result.status !== 'VERIFIED' && result.status !== buildStatus)) {
    throw new Error('Expected an unambiguous terminal Cloud Build status.');
  }
  const [source, setup, test] = stages(result);
  const nativeTestExits = nativeExits(result);
  const counts = { passed: result.passed ?? null, failed: result.failed ?? null, skipped: result.skipped ?? null };
  if (Object.values(counts).some((value) => value !== null && (!Number.isSafeInteger(value) || value < 0))) {
    throw new Error('Invalid native test count.');
  }
  const sourceVerified = source === 'SUCCESS';
  const testSetupVerified = sourceVerified && setup === 'SUCCESS';
  const firstIncomplete = [source, setup, test].findIndex((status) => status !== 'SUCCESS');
  if ((!testSetupVerified && (nativeTestExits.length || Object.values(counts).some((count) => count !== null))) ||
      (buildStatus === 'SUCCESS' && firstIncomplete >= 0)) {
    throw new Error('Cloud Build and native test evidence disagree with the lab stages.');
  }
  let testStatus = 'UNKNOWN';
  if (nativeTestExits.some((code) => code !== 0)) testStatus = 'FAIL';
  else if (buildStatus === 'SUCCESS' && nativeTestExits.length && !counts.failed) testStatus = 'PASS';
  const failureStage = buildStatus === 'SUCCESS' ? null : FAILURE_STAGES[firstIncomplete] ?? 'BUILD';
  return { buildStatus, sourceVerified, failureStage, testStatus, nativeTestExits, counts };
}

function correctionReceipt(root, relative) {
  const final = readJson(root, path.join(relative, 'cloud-final-receipt.json'));
  const approved = readJson(root, path.join(relative, 'request-APPROVED.json'));
  const submission = readJson(root, path.join(relative, 'submission-observation.json'));
  const { build } = final;
  const previous = approved.correction?.previousBuildId;
  if (typeof approved.requestId !== 'string' || !approved.requestId.endsWith('-correction') ||
      typeof previous !== 'string' || !BUILD_ID.test(previous) ||
      !build || build.id !== submission.id || build.logUrl !== submission.url ||
      typeof final.configSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(final.configSha256) ||
      final.configSha256 !== submission.configSha256 || final.postflight?.matchingBuilds !== 1 ||
      (build.status === 'SUCCESS' && final.dependencyGuard?.status !== 'PASS')) {
    throw new Error('Correction receipt does not match its approved request, submission, or postflight.');
  }
  return {
    approved,
    queueRequestId: approved.requestId.slice(0, -'-correction'.length),
    previousBuildId: previous.toLowerCase(),
    result: {
      requestId: approved.requestId,
      buildId: build.id,
      buildUrl: build.logUrl,
      status: build.status,
      finishTime: build.finishTime,
      steps: build.steps,
      commit: final.sourceCommit,
      tree: final.sourceTree,
      testCommand: final.testCommand,
      nativeTestExitCode: final.testExitCode,
      passed: final.testsPassed,
      failed: final.testsFailed,
      skipped: final.testsSkipped,
    },
  };
}

function readRun(root, jobs, name) {
  const relative = path.join('runs', name);
  const terminal = readJson(root, path.join(relative, 'terminal-result.json'), true);
  const correction = terminal ? null : correctionReceipt(root, relative);
  const result = terminal ?? correction.result;
  const paired = correction ? [correction.approved] : ['request.json', 'request-ready.json']
    .map((leaf) => readJson(root, path.join(relative, leaf), true)).filter(Boolean);
  const requestId = result.requestId ?? paired[0]?.requestId;
  if (typeof requestId !== 'string' || !SLUG.test(requestId)) throw new Error('Missing or invalid lab request ID.');
  const queueRequestId = correction?.queueRequestId ?? requestId;
  const entries = jobs.filter((job) => job?.requestId === queueRequestId);
  const prUrl = entries.length === 1 && entries[0].pr;
  const target = typeof prUrl === 'string' && prUrl.match(GITHUB_PR);
  const number = target ? Number(target[2]) : NaN;
  if (!Number.isSafeInteger(number)) throw new Error('Expected one canonical upstream PR in the lab queue.');

  const request = readJson(root, path.join('requests', queueRequestId + '.json'));
  const pin = requestPin(request, queueRequestId);
  if (paired.some((item) => JSON.stringify(requestPin(item, requestId)) !== JSON.stringify(pin))) {
    throw new Error('Paired and queued request pins disagree.');
  }
  if (normalizeCommit(result.commit) !== pin.commit ||
      (result.finalCommit !== undefined && normalizeCommit(result.finalCommit) !== pin.commit) ||
      normalizeCommit(result.tree) !== pin.tree ||
      (result.profile !== undefined && result.profile !== pin.profile)) {
    throw new Error('Terminal receipt does not match the pinned commit, tree, or profile.');
  }
  const commands = [result.testCommand, result.command].filter((value) => value !== undefined);
  if (!commands.length || commands.some((argv) => JSON.stringify(commandArgv(argv)) !== JSON.stringify(pin.command))) {
    throw new Error('Terminal receipt does not match the pinned test command.');
  }
  const outcome = testOutcome(result);
  return {
    ...buildIdentity(result),
    repo: target[1].toLowerCase(),
    number,
    requestId,
    queueRequestId,
    previousBuildId: correction?.previousBuildId ?? null,
    commit: pin.commit,
    testedCommit: outcome.nativeTestExits.length ? pin.commit : null,
    tree: pin.tree,
    finishedAt: completionTime(result.finishTime),
    scope: describeScope(pin),
    ...outcome,
  };
}

/** Read closed, operator-reviewed lab runs without executing their commands. */
export function readLabReceipts(labDir, runNames) {
  if (!labDir || !runNames.length) throw new Error('Specify --lab-dir and at least one run directory name.');
  if (runNames.some((name) => !SLUG.test(name))) throw new Error('Invalid lab run directory name.');
  const root = fs.realpathSync(labDir);
  const queue = readJson(root, 'queue.json');
  if (queue.schemaVersion !== 1 || !Array.isArray(queue.jobs)) throw new Error('Unsupported lab queue schema.');
  return runNames.map((name) => {
    try {
      return readRun(root, queue.jobs, name);
    } catch (err) {
      throw new Error('Lab run ' + name + ': ' + err.message);
    }
  });
}
