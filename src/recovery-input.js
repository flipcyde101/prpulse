import fs from 'node:fs';
import path from 'node:path';
import { commandArgv, completionTime, normalizeCommit } from './lab-receipts.js';

const MAX_BYTES = 1024 * 1024;
const REPO = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i;
const KINDS = ['REQUESTED_UPDATE', 'ACKNOWLEDGED', 'DECLINED'];
const REVIEWS = ['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED', 'NONE', 'UNKNOWN'];
const MERGEABLE = ['CONFLICTING', 'MERGEABLE', 'UNKNOWN'];
const UNSAFE_TEXT = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

export class RecoveryError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// Preserve the same code-unit order on every host, independent of locale.
export function compare(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function requireLocal(value) {
  if (!value || UNSAFE_TEXT.test(value) || /^[/\\]{2}/.test(value)) {
    throw new Error('Expected a local path.');
  }
}

// The caller chooses the workspace before invoking the CLI. Resolve each
// component from an actual directory entry, without following links.
export function recoveryPath(value) {
  const cwd = process.cwd();
  requireLocal(cwd);
  requireLocal(value);
  const relative = path.relative(cwd, value);
  const parts = relative.split(path.sep);
  if (path.isAbsolute(relative) || parts.includes('..')) {
    throw new Error('Expected a path inside the working directory.');
  }
  let current = fs.realpathSync(cwd);
  requireLocal(current);
  if (!relative) return current;
  for (const part of parts) {
    const entry = fs.readdirSync(current, { withFileTypes: true }).find((item) => item.name === part);
    if (!entry || entry.isSymbolicLink()) throw new Error('Expected a local entry without links.');
    current = path.join(current, entry.name);
  }
  return current;
}

export function check(ok, where) {
  if (!ok) throw new RecoveryError('INVALID_SNAPSHOT', 'Invalid recovery snapshot at ' + where + '.');
}

export function fields(value, keys, where) {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every((key) => keys.includes(key)), where);
}

function list(items, where, limit = 100) {
  check(Array.isArray(items) && items.length <= limit, where);
  return items;
}

export function timestamp(value, where) {
  try {
    return completionTime(value);
  } catch {
    check(false, where + ' (expected UTC timestamp)');
  }
}

function repository(value, where) {
  check(typeof value === 'string' && REPO.test(value) && !/\/\.{1,2}$/.test(value), where);
  return value.toLowerCase();
}

export function commit(value, where) {
  const oid = normalizeCommit(value);
  check(oid && !/^0+$/.test(oid), where + ' (expected full commit ID)');
  return oid;
}

// Paths are evidence only. Never resolve them against a checkout or pass them to Git.
export function validPath(file) {
  return typeof file === 'string' && file.length <= 4096 && file.isWellFormed() &&
    !/[\\:]/.test(file) && !UNSAFE_TEXT.test(file) &&
    file.split('/').every((part) => part && part !== '.' && part !== '..');
}

function paths(files, where) {
  if (files === undefined) return null;
  check(list(files, where, 10000).every(validPath), where + ' (expected relative Git paths)');
  return [...new Set(files)].sort(compare);
}

function readPr(pr, index, asOf) {
  const where = 'prs[' + index + ']';
  fields(pr, [
    'repo', 'number', 'state', 'headOid', 'baseOid', 'updatedAt', 'reviewDecision',
    'maintainerResponses', 'mergeable', 'changedFiles', 'upstreamFiles', 'conflictFiles', 'supersededBy',
  ], where);
  const repo = repository(pr.repo, where + '.repo');
  check(Number.isSafeInteger(pr.number) && pr.number > 0, where + '.number');
  check(['OPEN', 'CLOSED', 'MERGED'].includes(pr.state), where + '.state');
  const headOid = commit(pr.headOid, where + '.headOid');
  const baseOid = commit(pr.baseOid, where + '.baseOid');
  const updatedAt = timestamp(pr.updatedAt, where + '.updatedAt');
  check(updatedAt <= asOf, where + '.updatedAt (later than asOf)');
  const reviewDecision = pr.reviewDecision ?? 'UNKNOWN';
  const mergeable = pr.mergeable ?? 'UNKNOWN';
  check(REVIEWS.includes(reviewDecision), where + '.reviewDecision');
  check(MERGEABLE.includes(mergeable), where + '.mergeable');
  const changedFiles = paths(pr.changedFiles, where + '.changedFiles');
  const upstreamFiles = paths(pr.upstreamFiles, where + '.upstreamFiles');
  const conflictFiles = paths(pr.conflictFiles, where + '.conflictFiles');
  check(!conflictFiles?.length || mergeable !== 'MERGEABLE', where + '.conflictFiles vs mergeable');
  const supersededBy = pr.supersededBy === undefined ? null : commit(pr.supersededBy, where + '.supersededBy');
  check(!supersededBy || (supersededBy !== headOid && pr.state !== 'MERGED'), where + '.supersededBy');

  const responses = pr.maintainerResponses === undefined ? [] : list(pr.maintainerResponses, where + '.maintainerResponses');
  const history = responses.map((response, i) => {
    const field = where + '.maintainerResponses[' + i + ']';
    fields(response, ['author', 'kind', 'at'], field);
    const { author, kind } = response;
    check(typeof author === 'string' && /^[a-z0-9][a-z0-9-]{0,38}$/i.test(author), field + '.author');
    check(KINDS.includes(kind), field + '.kind');
    const at = timestamp(response.at, field + '.at');
    check(at <= updatedAt, field + '.at (later than updatedAt)');
    return { author, kind, at };
  }).sort((a, b) => compare(b.at, a.at));
  check(history.every((item, i) => item.at !== history[i - 1]?.at), where + '.maintainerResponses (ambiguous time)');
  return {
    id: repo + '#' + pr.number, repo, number: pr.number, headOid, baseOid, state: pr.state,
    updatedAt, reviewDecision, latestResponse: history[0] ?? null, mergeable, supersededBy,
    changedFiles, upstreamFiles, conflictFiles,
  };
}

function readSuite(suite, where, fallback = false) {
  fields(suite, fallback ? ['id', 'command'] : ['id', 'command', 'covers'], where);
  check(typeof suite.id === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(suite.id), where + '.id');
  try {
    commandArgv(suite.command);
  } catch {
    check(false, where + '.command (expected argv)');
  }
  check(suite.command.every((arg) => arg.isWellFormed() && !UNSAFE_TEXT.test(arg)), where + '.command');
  const result = { id: suite.id, command: suite.command };
  if (!fallback) {
    result.covers = paths(suite.covers, where + '.covers');
    check(result.covers?.length, where + '.covers');
  }
  return result;
}

export function parseRecoverySnapshot(input) {
  fields(input, ['schemaVersion', 'asOf', 'prs', 'verification'], 'root');
  check(input.schemaVersion === 1, 'schemaVersion (expected 1)');
  const asOf = timestamp(input.asOf, 'asOf');
  const prs = list(input.prs, 'prs').map((pr, i) => readPr(pr, i, asOf));
  check(new Set(prs.map((pr) => pr.id)).size === prs.length, 'prs (duplicate PR)');
  const verification = new Map();
  const profiles = input.verification === undefined ? [] : list(input.verification, 'verification');
  for (const [i, profile] of profiles.entries()) {
    const where = 'verification[' + i + ']';
    fields(profile, ['repo', 'suites', 'fallback'], where);
    const repo = repository(profile.repo, where + '.repo');
    check(!verification.has(repo), where + '.repo (duplicate profile)');
    const suites = list(profile.suites, where + '.suites').map((s, j) => readSuite(s, where + '.suites[' + j + ']'));
    const fallback = readSuite(profile.fallback, where + '.fallback', true);
    const ids = [...suites, fallback].map((s) => s.id);
    check(new Set(ids).size === ids.length, where + ' (duplicate suite)');
    verification.set(repo, { suites, fallback });
  }
  return { asOf, prs, verification };
}

export function readSnapshotFile(file, demo, parse = JSON.parse) {
  try {
    // The bundled demo is fixed at install time and needs no workspace access.
    const source = file === undefined ? demo : recoveryPath(file);
    const stat = fs.lstatSync(source);
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error();
    const bytes = fs.readFileSync(source);
    if (bytes.length > MAX_BYTES) throw new Error();
    return parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new RecoveryError('INPUT_ERROR', 'Supply a readable UTF-8 JSON file up to 1 MiB under the working directory without links.');
  }
}

export function readRecoverySnapshot(file) {
  return parseRecoverySnapshot(readSnapshotFile(file, new URL('../examples/recovery.json', import.meta.url)));
}
