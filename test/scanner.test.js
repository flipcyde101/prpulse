import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  matchCheckoutForPr,
  normalizeGithubRepo,
  parseGitRemotes,
  scanProjectsDir,
} from '../src/scanner.js';

const tempDirs = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('scanner', () => {
  it('normalizes GitHub remote URLs across HTTPS and SSH formats', () => {
    assert.equal(
      normalizeGithubRepo('https://github.com/Octo/My-Repo.git'),
      'octo/my-repo'
    );
    assert.equal(
      normalizeGithubRepo('https://github.com/Octo/My-Repo'),
      'octo/my-repo'
    );
    assert.equal(
      normalizeGithubRepo('git@github.com:Octo/My-Repo.git'),
      'octo/my-repo'
    );
    assert.equal(
      normalizeGithubRepo('ssh://git@github.com/Octo/My-Repo.git'),
      'octo/my-repo'
    );
    assert.equal(normalizeGithubRepo('https://gitlab.com/octo/repo.git'), null);
  });

  it('parses deduplicated remotes from git remote -v output', () => {
    const out = [
      'origin\tgit@github.com:Acme/Widget.git (fetch)',
      'origin\tgit@github.com:Acme/Widget.git (push)',
      'upstream\thttps://github.com/Upstream/Widget.git (fetch)',
    ].join('\n');
    assert.deepEqual(parseGitRemotes(out), ['acme/widget', 'upstream/widget']);
  });

  it('scans projectsDir and matches PRs preferring active branch checkout', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prpulse-scan-'));
    tempDirs.push(root);

    const repoMain = path.join(root, 'widget');
    const repoWorktree = path.join(root, 'widget-wt');
    await fs.mkdir(path.join(repoMain, '.git'), { recursive: true });
    await fs.mkdir(path.join(repoWorktree, '.git'), { recursive: true });

    const execGit = async (args, cwd) => {
      if (args[0] === 'remote') {
        return 'origin\thttps://github.com/acme/widget.git (fetch)\n';
      }
      if (args[0] === 'rev-parse') {
        return cwd === repoWorktree ? 'feat/fix-bug\n' : 'main\n';
      }
      if (args[0] === 'for-each-ref') {
        return cwd === repoWorktree ? 'feat/fix-bug\n' : 'main\nfeat/other\n';
      }
      return '';
    };

    const checkouts = await scanProjectsDir(root, { execGit });
    assert.equal(checkouts.length, 2);

    const matched = matchCheckoutForPr(checkouts, 'Acme/Widget', 'feat/fix-bug');
    assert.equal(matched.localPath, repoWorktree);
    assert.equal(matched.localBranch, 'feat/fix-bug');
    assert.equal(matched.branchMatches, true);

    const fallback = matchCheckoutForPr(checkouts, 'Acme/Widget', 'feat/unknown');
    assert.ok(fallback.localPath);
    assert.equal(fallback.branchMatches, false);

    assert.equal(matchCheckoutForPr(checkouts, 'other/repo', 'main'), null);
  });
});
