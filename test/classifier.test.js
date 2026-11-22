import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CLASSIFICATIONS,
  classifyPr,
  extractFailingChecks,
  extractUnresolvedThreads,
} from '../src/classifier.js';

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

  it('extractFailingChecks and extractUnresolvedThreads handle empty inputs', () => {
    assert.deepEqual(extractFailingChecks(null), []);
    assert.deepEqual(extractUnresolvedThreads(undefined), []);
  });
});
