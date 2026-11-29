import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildBrief, formatBriefText } from '../src/brief.js';
import { CLASSIFICATIONS } from '../src/classifier.js';

const headOid = 'a'.repeat(40);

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
    assert.ok(brief.suggestedActions.some((a) => a.includes('verify the PR head')));
    assert.ok(brief.suggestedActions.some((a) => a.includes('acme/app:main')));
    assert.doesNotMatch(brief.suggestedActions.join(' '), /git checkout|git rebase/);

    const text = formatBriefText(brief);
    assert.match(text, /# PR Brief: acme\/app#42/);
    assert.match(text, /Local Path: D:\\Codex\\Projects\\app/);
    assert.match(text, /node-test: FAILURE/);
    assert.match(text, /src\/worker\.js:88/);
    assert.match(text, /@reviewer: Avoid busy loop here/);
  });

  it('labels a same-named but different local head as a hint and qualifies empty results', () => {
    const localHeadOid = 'b'.repeat(40);
    const brief = buildBrief({
      id: 'acme/app#7', repo: 'acme/app', number: 7, classification: 'WAITING',
      localPath: 'D:/fixtures/app', localBranch: 'change', headRef: 'change',
      headRepo: 'fork/app', headOid, localHeadOid,
      checkoutMatch: 'branch-name-only', syncedAt: '2026-10-01T00:00:00Z',
      checksComplete: false, reviewThreadsComplete: false,
      pendingChecks: [{ name: 'build' }], evidenceIssues: ['More checks were not fetched'],
    });
    assert.equal(brief.branches.branchMatches, true);
    assert.equal(brief.branches.checkoutMatch, 'branch-name-only');
    assert.equal(brief.branches.headOid, headOid);
    assert.deepEqual(brief.evidenceIssues, ['More checks were not fetched']);
    const text = formatBriefText(brief);
    assert.match(text, /Head Repository: fork\/app/);
    assert.ok(text.includes(`Head OID: ${headOid}`));
    assert.ok(text.includes(`Local HEAD OID: ${localHeadOid}`));
    assert.match(text, /Local Branch: change/);
    assert.match(text, /branch-name-only.*different commit/i);
    assert.match(text, /None observed \(check evidence incomplete\)/);
    assert.match(text, /None observed \(review thread evidence incomplete\)/);
    assert.match(text, /Pending Checks: build/);
    assert.match(text, /confirm any missing evidence/);
    assert.match(text, /2026-10-01T00:00:00Z/);
    assert.doesNotMatch(text, /ready to merge|git checkout/i);
  });

  it('reports the exact revision recorded at sync without requiring a matching branch name', () => {
    const brief = buildBrief({
      id: 'acme/app#8', repo: 'acme/app', number: 8, classification: 'READY',
      localPath: 'D:/fixtures/app', headRef: 'change', headRepo: 'fork/app',
      headOid, localHeadOid: headOid, checkoutMatch: 'exact-head',
      checksComplete: true, reviewThreadsComplete: true, syncedAt: '2026-10-01T00:00:00Z',
    });
    assert.equal(brief.branches.branchMatches, false);
    const text = formatBriefText(brief);
    assert.match(text, /exact-head.*at scan time/i);
    assert.match(text, /READY in this snapshot/);
    assert.doesNotMatch(text, /PR is ready to merge|git checkout|confirm any missing evidence|Pending Checks:/i);
  });
});
