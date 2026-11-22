import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildBrief, formatBriefText } from '../src/brief.js';
import { CLASSIFICATIONS } from '../src/classifier.js';

describe('brief', () => {
  it('builds and formats a complete rework + conflict brief', () => {
    const pr = {
      id: 'acme/app#42',
      repo: 'acme/app',
      number: 42,
      title: 'Refactor queue worker',
      url: 'https://github.com/acme/app/pull/42',
      author: 'octocat',
      headRef: 'feat/queue',
      baseRef: 'main',
      isDraft: false,
      mergeable: 'CONFLICTING',
      mergeStateStatus: 'DIRTY',
      reviewDecision: 'CHANGES_REQUESTED',
      classification: CLASSIFICATIONS.MERGE_CONFLICT,
      priority: 2,
      localPath: 'D:\\Codex\\Projects\\app',
      localBranch: 'main',
      reasons: ['mergeable=CONFLICTING', '1 unresolved review thread(s)'],
      failingChecks: [
        {
          name: 'node-test',
          status: 'COMPLETED',
          conclusion: 'FAILURE',
          url: 'https://github.com/acme/app/actions/runs/9',
        },
      ],
      unresolvedThreads: [
        {
          path: 'src/worker.js',
          line: 88,
          isOutdated: false,
          comments: [{ author: 'reviewer', body: 'Avoid busy loop here' }],
        },
      ],
      syncedAt: '2026-11-22T00:00:00Z',
    };

    const brief = buildBrief(pr);
    assert.equal(brief.mergeState.hasConflict, true);
    assert.equal(brief.branches.branchMatches, false);
    assert.ok(brief.suggestedActions.some((a) => a.includes('git checkout feat/queue')));
    assert.ok(brief.suggestedActions.some((a) => a.includes('git rebase origin/main')));

    const text = formatBriefText(brief);
    assert.match(text, /# PR Brief: acme\/app#42/);
    assert.match(text, /Local Path: D:\\Codex\\Projects\\app/);
    assert.match(text, /node-test: FAILURE/);
    assert.match(text, /src\/worker\.js:88/);
    assert.match(text, /@reviewer: Avoid busy loop here/);
  });
});
