import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { runCli } from '../src/cli.js';

const execFileAsync = promisify(execFile);
const tempDirs = [];
const projectRoot = path.resolve(import.meta.dirname, '..');

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function createStreamCapture() {
  let buf = '';
  return {
    stream: {
      write(chunk) {
        buf += String(chunk);
        return true;
      },
    },
    text: () => buf,
  };
}

describe('cli', () => {
  it('prints help and version via bin/prpulse.js', async () => {
    const binPath = path.join(projectRoot, 'bin', 'prpulse.js');
    const helpRes = await execFileAsync(process.execPath, [binPath, '--help'], {
      windowsHide: true,
    });
    assert.match(helpRes.stdout, /prpulse sync/);
    assert.match(helpRes.stdout, /prpulse list/);
    assert.match(helpRes.stdout, /prpulse brief/);

    const verRes = await execFileAsync(process.execPath, [binPath, '--version'], {
      windowsHide: true,
    });
    assert.match(verRes.stdout.trim(), /^\d+\.\d+\.\d+$/);
  });

  it('runs sync, list, and brief end-to-end in-process with mocked gh/git', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prpulse-cli-'));
    tempDirs.push(root);
    const projectsDir = path.join(root, 'projects');
    const repoDir = path.join(projectsDir, 'demo');
    await fs.mkdir(path.join(repoDir, '.git'), { recursive: true });
    const dbPath = path.join(root, 'prpulse.db');
    const headOid = 'a'.repeat(40);
    const pageInfo = { hasNextPage: false };

    const execGh = async (args) => {
      if (args[0] === 'search') {
        return JSON.stringify([
          {
            number: 7,
            repository: { nameWithOwner: 'acme/demo' },
            title: 'Fix CI',
            url: 'https://github.com/acme/demo/pull/7',
            isDraft: false,
            updatedAt: '2026-11-22T01:00:00Z',
          },
          {
            number: 8,
            repository: { nameWithOwner: 'acme/demo' },
            title: 'Ready PR',
            url: 'https://github.com/acme/demo/pull/8',
            isDraft: false,
            updatedAt: '2026-11-22T01:00:00Z',
          },
        ]);
      }

      const num = Number.parseInt(
        args.find((a) => a.startsWith('number=')).slice('number='.length),
        10
      );
      assert.match(args.find((arg) => arg.startsWith('query=')), /\bheadRefOid\b/);
      if (num === 7) {
        return JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                number: 7,
                title: 'Fix CI',
                url: 'https://github.com/acme/demo/pull/7',
                state: 'OPEN',
                isDraft: false,
                headRefName: 'fix/ci',
                headRefOid: headOid,
                headRepository: { nameWithOwner: 'acme/demo' },
                baseRefName: 'main',
                mergeable: 'MERGEABLE',
                mergeStateStatus: 'UNSTABLE',
                reviewDecision: 'APPROVED',
                commits: {
                  nodes: [
                    {
                        commit: {
                          oid: headOid,
                          statusCheckRollup: {
                            contexts: {
                              pageInfo,
                              nodes: [
                              {
                                __typename: 'CheckRun',
                                name: 'build',
                                status: 'COMPLETED',
                                conclusion: 'CANCELLED',
                                detailsUrl: 'https://github.com/acme/demo/runs/7',
                              },
                            ],
                          },
                        },
                      },
                    },
                  ],
                },
                reviewThreads: { nodes: [], pageInfo },
              },
            },
          },
        });
      }
      return JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              number: 8,
              title: 'Ready PR',
              url: 'https://github.com/acme/demo/pull/8',
              state: 'OPEN',
              isDraft: false,
              headRefName: 'feat/ready',
              headRefOid: 'b'.repeat(40),
              headRepository: { nameWithOwner: 'acme/demo' },
              baseRefName: 'main',
              mergeable: 'MERGEABLE',
              mergeStateStatus: 'CLEAN',
              reviewDecision: 'APPROVED',
              commits: { nodes: [{ commit: { oid: 'b'.repeat(40), statusCheckRollup: null } }] },
              reviewThreads: { nodes: [], pageInfo },
            },
          },
        },
      });
    };

    const execGit = async (args) => {
      if (args[0] === 'remote') return 'origin\thttps://github.com/acme/demo.git (fetch)\n';
      if (args[0] === 'rev-parse' && args[1] === '--verify') return `${headOid}\n`;
      if (args[0] === 'rev-parse') return 'fix/ci\n';
      if (args[0] === 'for-each-ref') return 'fix/ci\nmain\n';
      return '';
    };

    // 1. sync
    const out1 = createStreamCapture();
    const err1 = createStreamCapture();
    const code1 = await runCli(
      ['sync', '--projects-dir', projectsDir, '--db', dbPath],
      { stdout: out1.stream, stderr: err1.stream, execGh, execGit }
    );
    assert.equal(code1, 0, err1.text());
    assert.match(out1.text(), /Synced 2 open PR\(s\)/);

    // 2. list --needs-action
    const out2 = createStreamCapture();
    const code2 = await runCli(
      ['list', '--needs-action', '--db', dbPath],
      { stdout: out2.stream }
    );
    assert.equal(code2, 0);
    assert.match(out2.text(), /#7/);
    assert.match(out2.text(), /CI_RED/);
    assert.match(out2.text(), /exact-head/);
    assert.match(out2.text(), /cached snapshot/i);
    assert.doesNotMatch(out2.text(), /#8/);

    // 3. list --json
    const out3 = createStreamCapture();
    const code3 = await runCli(['list', '--json', '--db', dbPath], {
      stdout: out3.stream,
    });
    assert.equal(code3, 0);
    const parsedList = JSON.parse(out3.text());
    assert.equal(parsedList.length, 2);
    assert.equal(parsedList.find((pr) => pr.number === 8).classification, 'READY');

    // 4. brief 7 --json
    const out4 = createStreamCapture();
    const code4 = await runCli(['brief', '7', '--json', '--db', dbPath], {
      stdout: out4.stream,
    });
    assert.equal(code4, 0);
    const brief = JSON.parse(out4.text());
    assert.equal(brief.id, 'acme/demo#7');
    assert.equal(brief.headOid, 'a'.repeat(40));
    assert.deepEqual(brief.labReceipts, []);
    assert.equal(brief.localPath, repoDir);
    assert.equal(brief.branches.branchMatches, true);
    assert.equal(brief.branches.checkoutMatch, 'exact-head');
    assert.equal(brief.failingChecks[0].name, 'build');
    assert.equal(brief.failingChecks[0].conclusion, 'CANCELLED');
  });

  it('contains zero em dashes (U+2014) in any project file', async () => {
    const dirsToCheck = ['bin', 'src', 'test'];
    const files = ['package.json', 'README.md', 'LICENSE'];

    for (const dir of dirsToCheck) {
      const entries = await fs.readdir(path.join(projectRoot, dir), { recursive: true, withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile()) {
          files.push(path.relative(projectRoot, path.join(entry.parentPath, entry.name)));
        }
      }
    }

    for (const rel of files) {
      const content = await fs.readFile(path.join(projectRoot, rel), 'utf8');
      assert.equal(
        content.includes('\u2014'),
        false,
        `Found U+2014 em dash in ${rel}`
      );
    }
  });
});
