import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CLASSIFICATIONS,
  classifyPr,
  extractFailingChecks,
  extractUnresolvedThreads,
} from '../src/classifier.js';

const cleanPr = {
  isDraft: false,
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  reviewDecision: 'APPROVED',
  statusCheckRollup: [{ name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' }],
  reviewThreads: [],
};

describe('classifier', () => {
  it('classifies MERGE_CONFLICT when mergeable is CONFLICTING', () => {
    const res = classifyPr({
      mergeable: 'CONFLICTING',
      mergeStateStatus: 'DIRTY',
      reviewDecision: 'CHANGES_REQUESTED',
      statusCheckRollup: [{ name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }],
    });
    assert.equal(res.classification, CLASSIFICATIONS.MERGE_CONFLICT);
  });

  it('classifies NEEDS_REWORK when reviewDecision is CHANGES_REQUESTED', () => {
    const res = classifyPr({
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'BLOCKED',
      reviewDecision: 'CHANGES_REQUESTED',
      statusCheckRollup: [],
      reviewThreads: [],
    });
    assert.equal(res.classification, CLASSIFICATIONS.NEEDS_REWORK);
  });

  it('classifies NEEDS_REWORK when unresolved review threads exist', () => {
    const res = classifyPr({
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      reviewDecision: 'APPROVED',
      reviewThreads: [
        {
          id: 't1',
          isResolved: true,
          path: 'src/a.js',
          line: 10,
          comments: [{ author: { login: 'alice' }, body: 'Fixed' }],
        },
        {
          id: 't2',
          isResolved: false,
          path: 'src/b.js',
          line: 22,
          comments: [{ author: { login: 'bob' }, body: 'Handle null case' }],
        },
      ],
    });
    assert.equal(res.classification, CLASSIFICATIONS.NEEDS_REWORK);
    assert.equal(res.unresolvedThreads.length, 1);
    assert.equal(res.unresolvedThreads[0].path, 'src/b.js');
    assert.equal(res.unresolvedThreads[0].comments[0].author, 'bob');
    assert.equal(res.unresolvedThreads[0].comments[0].body, 'Handle null case');
  });

  it('classifies CI_RED on CheckRun or StatusContext failures', () => {
    const res = classifyPr({
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'UNSTABLE',
      reviewDecision: 'APPROVED',
      statusCheckRollup: [
        { name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' },
        {
          name: 'unit-tests',
          status: 'COMPLETED',
          conclusion: 'FAILURE',
          detailsUrl: 'https://github.com/org/repo/runs/1',
        },
        {
          context: 'ci/external',
          state: 'ERROR',
          targetUrl: 'https://ci.example.com/1',
        },
      ],
    });
    assert.equal(res.classification, CLASSIFICATIONS.CI_RED);
    assert.equal(res.failingChecks.length, 2);
    assert.deepEqual(
      res.failingChecks.map((c) => c.name),
      ['unit-tests', 'ci/external']
    );
  });

  it('classifies READY when approved, non-draft, and all checks pass', () => {
    const res = classifyPr({
      isDraft: false,
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      reviewDecision: 'APPROVED',
      statusCheckRollup: [
        { name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' },
      ],
      reviewThreads: [],
    });
    assert.equal(res.classification, CLASSIFICATIONS.READY);
  });

  it('classifies WAITING for draft PRs or pending checks', () => {
    const draft = classifyPr({
      isDraft: true,
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      reviewDecision: 'APPROVED',
    });
    assert.equal(draft.classification, CLASSIFICATIONS.WAITING);
    assert.ok(draft.reasons.includes('draft PR'));

    const pending = classifyPr({
      isDraft: false,
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'BLOCKED',
      reviewDecision: 'APPROVED',
      statusCheckRollup: [{ name: 'ci', status: 'IN_PROGRESS', conclusion: null }],
    });
    assert.equal(pending.classification, CLASSIFICATIONS.WAITING);
    assert.equal(pending.pendingChecks.length, 1);
  });

  for (const mergeStateStatus of ['BLOCKED', 'UNKNOWN', 'BEHIND', 'UNSTABLE', 'HAS_HOOKS', undefined]) {
    it(`does not let approval override merge state ${mergeStateStatus}`, () => {
      const result = classifyPr({ ...cleanPr, mergeStateStatus });
      assert.equal(result.classification, CLASSIFICATIONS.WAITING);
      assert.deepEqual(result.reasons, [`mergeStateStatus=${mergeStateStatus || 'UNKNOWN'}`]);
    });
  }

  it('requires explicit mergeability, review state, and non-draft status', () => {
    for (const missing of [
      { mergeable: 'UNKNOWN' },
      { reviewDecision: 'REVIEW_REQUIRED' },
      { reviewDecision: 'UNKNOWN' },
      { reviewDecision: undefined },
      { isDraft: undefined },
    ]) {
      assert.equal(classifyPr({ ...cleanPr, ...missing }).classification, CLASSIFICATIONS.WAITING);
    }
    assert.ok(classifyPr({ ...cleanPr, isDraft: undefined }).reasons.includes('Draft status is unknown'));
    assert.ok(classifyPr({ ...cleanPr, reviewDecision: 'REVIEW_REQUIRED' }).reasons.includes('reviewDecision=REVIEW_REQUIRED'));
    assert.equal(classifyPr({ ...cleanPr, reviewDecision: null }).classification, CLASSIFICATIONS.READY);
  });

  it('does not turn incomplete or unreadable evidence into READY', () => {
    for (const incomplete of [
      { statusCheckRollup: null },
      { statusCheckRollup: { nodes: [], pageInfo: { hasNextPage: true } } },
      { statusCheckRollup: { nodes: {} } },
      { reviewThreads: null },
      { reviewThreads: { nodes: [], pageInfo: { hasNextPage: true } } },
      { reviewThreads: [{ id: 'unknown-resolution' }] },
      { checksComplete: false },
      { evidenceIssues: ['GitHub returned partial PR details'] },
    ]) {
      assert.equal(classifyPr({ ...cleanPr, ...incomplete }).classification, CLASSIFICATIONS.WAITING);
    }
    assert.equal(classifyPr({ ...cleanPr, statusCheckRollup: [] }).classification, CLASSIFICATIONS.READY);
  });

  it('flags cancelled and stale check runs without treating them as passing', () => {
    const result = classifyPr({
      ...cleanPr,
      statusCheckRollup: [
        { name: 'build', status: 'COMPLETED', conclusion: 'CANCELLED' },
        { name: 'lint', status: 'COMPLETED', conclusion: 'STALE' },
      ],
    });
    assert.equal(result.classification, CLASSIFICATIONS.CI_RED);
    assert.deepEqual(result.failingChecks.map((check) => check.conclusion), ['CANCELLED', 'STALE']);
    assert.equal(result.checksComplete, true);
  });

  it('waits for unrecognized or unfinished check runs', () => {
    for (const check of [
      { name: 'lint', status: 'IN_PROGRESS', conclusion: 'SUCCESS' },
      { name: 'lint', status: 'COMPLETED', conclusion: null },
      { name: 'lint', status: 'UNKNOWN', conclusion: 'SUCCESS' },
      {},
    ]) {
      assert.equal(
        classifyPr({ ...cleanPr, statusCheckRollup: [check] }).classification,
        CLASSIFICATIONS.WAITING
      );
    }
    const result = classifyPr({
      ...cleanPr,
      statusCheckRollup: [
        { name: 'lint', status: 'COMPLETED', conclusion: 'NEUTRAL' },
        { name: 'build', status: 'COMPLETED', conclusion: 'SKIPPED' },
        { context: 'external', state: 'SUCCESS' },
      ],
    });
    assert.equal(result.classification, CLASSIFICATIONS.READY);
  });

  it('recognizes expected and pending status contexts without calling their data partial', () => {
    const result = classifyPr({
      ...cleanPr,
      statusCheckRollup: [{ context: 'build', state: 'EXPECTED' }, { context: 'lint', state: 'PENDING' }],
    });
    assert.equal(result.classification, CLASSIFICATIONS.WAITING);
    assert.equal(result.checksComplete, true);
    assert.deepEqual(result.pendingChecks.map((check) => check.name), ['build', 'lint']);
  });

  it('extractFailingChecks and extractUnresolvedThreads handle empty inputs', () => {
    assert.deepEqual(extractFailingChecks(null), []);
    assert.deepEqual(extractUnresolvedThreads(undefined), []);
  });
});
