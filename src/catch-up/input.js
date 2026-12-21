import { check, commit, compare, fields, parseRecoverySnapshot, timestamp } from '../recovery-input.js';

const CI = ['SUCCESS', 'FAILURE', 'ERROR', 'PENDING', 'EXPECTED', 'NONE'];
const MERGE = ['CLEAN', 'BEHIND', 'BLOCKED', 'DIRTY', 'DRAFT', 'HAS_HOOKS', 'UNKNOWN', 'UNSTABLE'];
const INTENT = ['CURRENT', 'DESIGN_CHANGED', 'API_CHANGED', 'COMPETING_OPEN', 'VERIFIED_REPLACEMENT', 'HOLD', 'DECLINED'];

// JSON.parse validates the bounded file but keeps only the last value for each key.
// Scan complete strings and object boundaries in the original text before using that result.
export function parseCatchUpJson(text) {
  const snapshot = JSON.parse(text);
  const objects = [];
  for (const [token, name, colon] of text.matchAll(/[{}]|("(?:[^"\\]|\\.)*")\s*(:)?/g)) {
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (colon) {
      const keys = objects.at(-1);
      const key = JSON.parse(name);
      if (keys.has(key)) throw new SyntaxError('Duplicate JSON field.');
      keys.add(key);
    }
  }
  return snapshot;
}

// GitHub GraphQL uses a signed Int. Never accept a URL, implicit repo or gh field syntax.
export function parseTarget(value) {
  const match = typeof value === 'string' &&
    /^([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)\/([a-z0-9_.-]{1,100})#([1-9][0-9]{0,9})$/i.exec(value);
  if (!match || match[1].includes('--') || /^\.{1,2}$/.test(match[2]) || Number(match[3]) > 2147483647) return null;
  return { owner: match[1], repo: match[2], number: Number(match[3]), id: value.toLowerCase() };
}

function readIssues(issues, pr, asOf) {
  if (issues === undefined) return null;
  check(Array.isArray(issues) && issues.length <= 10, 'issues');
  const seen = new Set([pr.id]);
  return issues.map((issue, i) => {
    const where = 'issues[' + i + ']';
    fields(issue, ['id', 'state', 'updatedAt', 'commentAt', 'reproduction'], where);
    const id = parseTarget(issue.id)?.id;
    check(id && !seen.has(id), where + '.id');
    seen.add(id);
    check(['OPEN', 'CLOSED'].includes(issue.state), where + '.state');
    const updatedAt = timestamp(issue.updatedAt, where + '.updatedAt');
    check(updatedAt <= asOf, where + '.updatedAt');
    const commentAt = issue.commentAt === undefined ? null : timestamp(issue.commentAt, where + '.commentAt');
    check(!commentAt || commentAt <= updatedAt, where + '.commentAt');
    check(issue.reproduction === undefined || (commentAt && issue.reproduction === true), where + '.reproduction');
    return { id, state: issue.state, updatedAt, commentAt, reproduction: issue.reproduction === true };
  }).sort((a, b) => compare(b.updatedAt, a.updatedAt) || compare(a.id, b.id));
}

function intentStatus(intent, pr, asOf, issues) {
  if (intent === undefined) return 'MISSING';
  fields(intent, ['headOid', 'baseOid', 'checkedAt', 'kind', 'otherPr'], 'intent');
  check(INTENT.includes(intent.kind), 'intent.kind');
  if (intent.kind === 'COMPETING_OPEN') {
    const other = parseTarget(intent.otherPr);
    check(other && other.id !== pr.id, 'intent.otherPr');
  } else {
    check(intent.otherPr === undefined, 'intent.otherPr');
  }
  check(intent.kind !== 'VERIFIED_REPLACEMENT' || pr.supersededBy, 'intent (missing supersededBy)');
  const head = commit(intent.headOid, 'intent.headOid');
  const base = commit(intent.baseOid, 'intent.baseOid');
  const at = timestamp(intent.checkedAt, 'intent.checkedAt');
  check(at <= asOf, 'intent.checkedAt');
  const newerIssue = issues?.some((issue) => issue.updatedAt > at);
  return head !== pr.headOid || base !== pr.baseOid || at < pr.updatedAt || newerIssue ? 'STALE' : 'CURRENT';
}

export function parseCatchUp(snapshot) {
  fields(snapshot, ['schemaVersion', 'asOf', 'prs', 'ci', 'isDraft', 'mergeStateStatus',
    'unresolvedThreads', 'issues', 'intent'], 'root');
  const { ci, isDraft, mergeStateStatus, unresolvedThreads, issues, intent, ...recovery } = snapshot;
  check(Array.isArray(recovery.prs) && recovery.prs.length === 1, 'prs (expected one PR)');
  const { asOf, prs: [pr] } = parseRecoverySnapshot(recovery);
  check(parseTarget(pr.id), 'prs[0].id');
  check(isDraft === undefined || typeof isDraft === 'boolean', 'isDraft');
  check(mergeStateStatus === undefined || MERGE.includes(mergeStateStatus), 'mergeStateStatus');
  check(unresolvedThreads === undefined || (Number.isSafeInteger(unresolvedThreads) &&
    unresolvedThreads >= 0 && unresolvedThreads <= 50), 'unresolvedThreads');
  let ciState = 'UNKNOWN';
  if (ci !== undefined) {
    fields(ci, ['headOid', 'state'], 'ci');
    check(CI.includes(ci.state), 'ci.state');
    ciState = commit(ci.headOid, 'ci.headOid') === pr.headOid ? ci.state : 'STALE';
  }
  const linked = readIssues(issues, pr, asOf);
  return { pr, ciState, issues: linked, intentStatus: intentStatus(intent, pr, asOf, linked), snapshot };
}
