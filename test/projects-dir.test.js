import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { defaultProjectsDir } from '../src/sync.js';

describe('defaultProjectsDir', () => {
  it('uses the current directory when PRPULSE_PROJECTS_DIR is unset', () => {
    assert.equal(defaultProjectsDir({}, '/work/here'), '/work/here');
  });

  it('prefers PRPULSE_PROJECTS_DIR when set', () => {
    assert.equal(defaultProjectsDir({ PRPULSE_PROJECTS_DIR: '/repos' }, '/work/here'), '/repos');
  });

  it('ignores a blank PRPULSE_PROJECTS_DIR', () => {
    assert.equal(defaultProjectsDir({ PRPULSE_PROJECTS_DIR: '   ' }, '/work/here'), '/work/here');
  });

  it('defaults to process.cwd() with no arguments', () => {
    const saved = process.env.PRPULSE_PROJECTS_DIR;
    delete process.env.PRPULSE_PROJECTS_DIR;
    try {
      assert.equal(defaultProjectsDir(), process.cwd());
    } finally {
      if (saved !== undefined) process.env.PRPULSE_PROJECTS_DIR = saved;
    }
  });
});

describe('help text', () => {
  it('does not name a machine-specific folder', async () => {
    const { HELP_TEXT } = await import('../src/cli.js');
    assert.match(HELP_TEXT, /--projects-dir <dir> .*PRPULSE_PROJECTS_DIR, else current dir/);
    assert.doesNotMatch(HELP_TEXT, /\b[A-Z]:[\\/]/);
  });
});
