import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyPr } from '../src/classifier.js';
import { fetchOpenPrs, fetchPrDetails } from '../src/gh.js';

const headOid = 'a'.repeat(40);
const pageInfo = { hasNextPage: false };
const check = { name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' };
const commit = {
  oid: headOid,
  statusCheckRollup: { contexts: { nodes: [check], pageInfo } },
};

function details(overrides = {}, errors) {
  return JSON.stringify({
    data: { repository: { pullRequest: {
      number: 3,
      state: 'OPEN',
      headRepository: { nameWithOwner: 'fork/repo' },
      headRefOid: headOid,
      headRefName: 'change',
      baseRefName: 'main',
      isDraft: false,
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      reviewDecision: null,
      reviewThreads: { nodes: [], pageInfo },
      commits: { nodes: [{ commit }] },
      ...overrides,
    } } },
    errors,
  });
}

const fetchFixture = (overrides, errors) => fetchPrDetails('upstream/repo', 3, {
  execGh: async () => details(overrides, errors),
});

describe('GitHub evidence', () => {
  it('requests and returns fork identity, head OID, and head-bound check data', async () => {
    const pr = await fetchPrDetails('upstream/repo', 3, {
      execGh: async (args) => {
        const query = args.find((arg) => arg.startsWith('query='));
        assert.match(query, /headRepository\s*\{\s*nameWithOwner/);
        assert.match(query, /\bheadRefOid\b/);
        assert.match(query, /commit\s*\{\s*oid\b/);
        assert.match(query, /contexts\(first: 100\)\s*\{\s*pageInfo\s*\{\s*hasNextPage/);
        assert.match(query, /reviewThreads\(first: 50\)\s*\{\s*pageInfo\s*\{\s*hasNextPage/);
        return details();
      },
    });
    assert.equal(pr.repo, 'upstream/repo');
    assert.equal(pr.headRepo, 'fork/repo');
    assert.equal(pr.headOid, headOid);
    assert.equal(classifyPr(pr).classification, 'READY');
  });

  it('keeps missing or truncated collections from becoming ready', async () => {
    for (const overrides of [
      { commits: { nodes: [] } },
      { commits: { nodes: [{ commit: { ...commit, oid: 123 } }] } },
      { commits: { nodes: [{ commit: { oid: headOid } }] } },
      { commits: { nodes: [{ commit: { ...commit, statusCheckRollup: { contexts: { nodes: [] } } } }] } },
      { commits: { nodes: [{ commit: { ...commit, statusCheckRollup: {
        contexts: { nodes: [check], pageInfo: { hasNextPage: true } },
      } } }] } },
      { reviewThreads: { nodes: [], pageInfo: { hasNextPage: true } } },
      { reviewThreads: null },
      { state: null },
      { headRepository: null },
      { headRepository: { nameWithOwner: 'repo-without-owner' } },
      { headRefName: null },
      { headRefOid: 'abc', commits: { nodes: [{ commit: { oid: 'abc', statusCheckRollup: null } }] } },
    ]) {
      assert.equal(classifyPr(await fetchFixture(overrides)).classification, 'WAITING', JSON.stringify(overrides));
    }
    const noChecks = await fetchFixture({ commits: { nodes: [{ commit: { oid: headOid, statusCheckRollup: null } }] } });
    assert.equal(noChecks.checksComplete, true);
    assert.equal(classifyPr(noChecks).classification, 'READY');
  });

  it('reports omitted merge and review fields as partial data', async () => {
    for (const field of ['isDraft', 'mergeable', 'mergeStateStatus', 'reviewDecision']) {
      const pr = await fetchFixture({ [field]: undefined });
      assert.equal(classifyPr(pr).classification, 'WAITING', field);
      assert.match(pr.evidenceIssues.join(' '), /did not return all merge and review fields/, field);
    }
  });

  it('does not attribute an old commit failure to the current head', async () => {
    const pr = await fetchFixture({ headRefOid: 'b'.repeat(40), commits: { nodes: [{ commit: {
      ...commit,
      statusCheckRollup: { contexts: { nodes: [{ ...check, conclusion: 'FAILURE' }], pageInfo } },
    } }] } });
    const result = classifyPr(pr);
    assert.equal(result.classification, 'WAITING');
    assert.deepEqual(result.failingChecks, []);
    assert.match(result.reasons.join(' '), /does not match the PR head/);
  });

  it('does not erase the distinction between clean evidence and GraphQL errors with data', async () => {
    const pr = await fetchFixture({}, [{ message: 'A field could not be fetched' }]);
    assert.equal(classifyPr(pr).classification, 'WAITING');
    assert.equal(pr.checksComplete, false);
    assert.equal(pr.reviewThreadsComplete, false);
    assert.match(pr.evidenceIssues.join(' '), /GraphQL errors/);
  });

  it('rejects invalid search data instead of accepting the wrong PR or clearing the cache', async () => {
    for (const payload of ['', '{}', '[{"repository":{"nameWithOwner":"repo"},"number":3}]',
      '[{"repository":{"nameWithOwner":"upstream/repo"},"number":3.5}]']) {
      await assert.rejects(fetchOpenPrs({ execGh: async () => payload }));
    }
    assert.deepEqual(await fetchOpenPrs({ execGh: async () => '[]' }), []);
  });

  it('rejects detail data for a different PR number', async () => {
    await assert.rejects(fetchFixture({ number: 4 }), /#3 not found/);
  });
});
