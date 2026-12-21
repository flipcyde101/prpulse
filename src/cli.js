import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { formatActionsEvidence, readActionsEvidence } from './actions-evidence.js';
import { buildBrief, formatBriefText } from './brief.js';
import { formatCatchUp, readCatchUp } from './catch-up/index.js';
import { findPr, listLabReceipts, listPrs, openDatabase, saveLabReceipts } from './db.js';
import { formatPrTable, formatSyncSummary } from './format.js';
import { readLabReceipts } from './lab-receipts.js';
import { RecoveryError } from './recovery-input.js';
import { formatRecovery, readRecovery } from './recovery.js';
import { DEFAULT_AUTHOR, defaultProjectsDir, syncPrs } from './sync.js';

const pkg = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')
);

export const HELP_TEXT = `prpulse v${pkg.version} - Sync open GitHub PRs, map local checkouts, and generate rework briefs.

Usage:
  prpulse sync [options]                 Fetch open PRs, scan local repos, and update SQLite cache
  prpulse list [options]                 Print prioritized table of synced PRs
  prpulse brief <pr-number-or-url>       Generate an agent-ready rework/conflict brief
  prpulse catch-up owner/repo#number     Read one GitHub PR and its linked issues
  prpulse catch-up --input <file>        Decide whether to resume one PR offline
  prpulse catch-up --demo                Try the four-line catch-up brief
  prpulse recovery --input <file>        Rank offline PRs and plan isolated repairs
  prpulse recovery --demo                Try the bundled recovery snapshot
  prpulse lab-import <run-name...>       Import verified terminal lab receipts
  prpulse lab-list --json                Read stored receipts without syncing GitHub
  prpulse actions-evidence --input <file>  Relate supplied GitHub Actions evidence to the synced PR (read-only)

Commands & Options:
  sync
    --projects-dir <dir>   Root directory to scan for git repos (default: $PRPULSE_PROJECTS_DIR, else current dir)
    --author <user>        GitHub PR author filter (default: ${DEFAULT_AUTHOR})
    --db <path>            Override SQLite database path
    --json                 Output sync result as JSON

  list
    --needs-action         Show only NEEDS_REWORK, MERGE_CONFLICT, and CI_RED PRs
    --db <path>            Override SQLite database path
    --json                 Output PR list as JSON

  brief <pr-number-or-url>
    --db <path>            Override SQLite database path
    --json                 Output structured brief as JSON

  catch-up
    --input <file>         One local version 1 catch-up snapshot
    --demo                 Use the bundled example
    --json                 Output the decision and reusable evidence

  recovery
    --input <file>         Version 1 recovery snapshot under the working directory
    --demo                 Use synthetic data instead of --input
    --simulate <mode>      Opt in to a local merge or rebase simulation at exact commits
    --repo <dir>           Required with --simulate, one repository in the working directory
                           Use local paths without links. Set PRPULSE_GIT for a custom Git executable.
    --json                 Output the ranked queue, evidence and approval-gated job plans

  lab-import <run-name...>
    --lab-dir <dir>        Lab directory containing queue.json, requests, and runs
    --db <path>            Override SQLite database path
    --json                 Output import counts as JSON

  lab-list
    --db <path>            Read an existing SQLite database
    --json                 Output verified receipts as JSON

  actions-evidence
    --input <file>         JSON evidence (PR URL, head, runs); no logs or secrets
    --db <path>            Read an existing SQLite database (never written)
    --json                 Output evidence as JSON

Global Options:
  -h, --help               Show this help message
  -v, --version            Show version number
`;

function recoveryFailure(err, json, stderr) {
  const { code, message } = err instanceof RecoveryError ? err : new RecoveryError(
    'RECOVERY_IO', 'Check local repository access and writable temporary storage, then retry.'
  );
  stderr.write(json ? JSON.stringify({ schemaVersion: 1, error: { code, message } }) + '\n' :
    'Error [' + code + ']: ' + message + '\n');
  return 1;
}

/**
 * Run the prpulse CLI with given argv and optional dependency overrides.
 */
export async function runCli(
  argv,
  { stdout = process.stdout, stderr = process.stderr, execGh, execGit } = {}
) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      tokens: true,
      options: {
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
        'projects-dir': { type: 'string' },
        author: { type: 'string' },
        'needs-action': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        db: { type: 'string' },
        'lab-dir': { type: 'string' },
        input: { type: 'string' },
        demo: { type: 'boolean' },
        simulate: { type: 'string' },
        repo: { type: 'string' },
      },
    });
  } catch (err) {
    if (argv[0] === 'recovery' || argv[0] === 'catch-up') {
      return recoveryFailure(new RecoveryError('USAGE', `Check ${argv[0]} options with prpulse ${argv[0]} --help.`),
        argv.includes('--json'), stderr);
    }
    stderr.write(`Error: ${err.message}\n\n${HELP_TEXT}`);
    return 1;
  }

  const { values, positionals } = parsed;

  if (values.version) {
    stdout.write(`${pkg.version}\n`);
    return 0;
  }

  if (values.help || positionals.length === 0) {
    stdout.write(HELP_TEXT);
    return 0;
  }

  const [command, ...rest] = positionals;

  if (command === 'catch-up') {
    try {
      const options = parsed.tokens.filter((token) => token.kind === 'option').map((token) => token.name);
      if (options.length !== new Set(options).size || options.some((name) => !['input', 'demo', 'json'].includes(name))) {
        throw new RecoveryError('USAGE', 'Use only catch-up options, once each. See prpulse catch-up --help.');
      }
      const result = await readCatchUp(values, rest, execGh);
      stdout.write((values.json ? JSON.stringify(result, null, 2) : formatCatchUp(result)) + '\n');
      return 0;
    } catch (err) {
      return recoveryFailure(err instanceof RecoveryError ? err :
        new RecoveryError('CATCH_UP_ERROR', 'Check the supplied evidence and retry.'), values.json, stderr);
    }
  }

  if (command === 'recovery') {
    try {
      const options = parsed.tokens.filter((token) => token.kind === 'option').map((token) => token.name);
      if (rest.length || options.length !== new Set(options).size ||
          options.some((name) => !['input', 'demo', 'simulate', 'repo', 'json'].includes(name))) {
        throw new RecoveryError('USAGE', 'Use only recovery options, once each. See prpulse recovery --help.');
      }
      const result = readRecovery(values);
      stdout.write((values.json ? JSON.stringify(result, null, 2) : formatRecovery(result)) + '\n');
      return result.failedSimulations ? 2 : 0;
    } catch (err) {
      return recoveryFailure(err, values.json, stderr);
    }
  }

  if (values.demo || values.repo !== undefined || values.simulate !== undefined) {
    stderr.write('Error: --demo, --repo and --simulate are only available for recovery.\n');
    return 1;
  }

  try {
    if (command === 'lab-import') {
      const receipts = readLabReceipts(values['lab-dir'], rest);
      const db = openDatabase(values.db);
      try {
        const result = saveLabReceipts(db, receipts);
        stdout.write(values.json
          ? JSON.stringify(result, null, 2) + '\n'
          : 'Imported ' + result.imported + ' lab receipt(s). ' + result.unchanged + ' already recorded.\n');
      } finally {
        db.close();
      }
      return 0;
    }

    if (command === 'lab-list') {
      if (rest.length || !values.json) {
        throw new Error('Usage: prpulse lab-list --json [--db <path>]');
      }
      stdout.write(JSON.stringify(listLabReceipts(values.db), null, 2) + '\n');
      return 0;
    }

    if (command === 'actions-evidence') {
      if (rest.length) throw new Error('Usage: prpulse actions-evidence --input <file> [--db <path>] [--json]');
      const result = readActionsEvidence(values.input, values.db);
      stdout.write(values.json ? JSON.stringify(result, null, 2) + '\n' : formatActionsEvidence(result) + '\n');
      return 0;
    }

    if (command === 'sync') {
      const result = await syncPrs({
        projectsDir: values['projects-dir'] || defaultProjectsDir(),
        author: values.author || DEFAULT_AUTHOR,
        dbPath: values.db,
        execGh,
        execGit,
      });

      if (values.json) {
        stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        stdout.write(`${formatSyncSummary(result)}\n`);
      }
      return 0;
    }

    if (command === 'list') {
      const db = openDatabase(values.db);
      let prs;
      try {
        prs = listPrs(db, { needsAction: values['needs-action'] });
      } finally {
        db.close();
      }

      if (values.json) {
        stdout.write(`${JSON.stringify(prs, null, 2)}\n`);
      } else {
        stdout.write(`${formatPrTable(prs)}\n`);
      }
      return 0;
    }

    if (command === 'brief') {
      const target = rest[0];
      if (!target) {
        stderr.write('Error: `prpulse brief` requires a PR number, owner/repo#number, or URL.\n');
        return 1;
      }

      const db = openDatabase(values.db);
      let pr;
      try {
        pr = findPr(db, target);
      } finally {
        db.close();
      }

      const brief = buildBrief(pr);
      if (values.json) {
        stdout.write(`${JSON.stringify(brief, null, 2)}\n`);
      } else {
        stdout.write(`${formatBriefText(brief)}\n`);
      }
      return 0;
    }

    stderr.write(`Error: Unknown command "${command}".\n\n${HELP_TEXT}`);
    return 1;
  } catch (err) {
    stderr.write(`Error: ${err.message}\n`);
    return 1;
  }
}
