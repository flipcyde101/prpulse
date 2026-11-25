# prpulse

Zero-dependency Node 24 CLI to sync your open GitHub pull requests, map them to local git checkouts, classify blockers, and generate structured briefs for coding agents.

## Requirements

- Node.js >= 24 (uses built-in `node:sqlite` and `node:test`)
- `gh` CLI (authenticated)
- `git` CLI

## Usage

```bash
# Fetch open PRs, scan local checkouts, and store in ~/.prpulse/prpulse.db
prpulse sync --projects-dir D:\Codex\Projects --author @me

# Print prioritized PR table
prpulse list
prpulse list --needs-action
prpulse list --json

# Generate an agent-ready rework or conflict brief
prpulse brief 42
prpulse brief owner/repo#42
prpulse brief https://github.com/owner/repo/pull/42 --json
```

## Lab test receipts

Import completed, reviewed Google Cloud test lab runs by directory name. Use the
same SQLite database for `sync`, `lab-import`, `list`, and `brief`.

```powershell
$env:PRPULSE_DB = '.\prpulse.db'
$labDir = '.\path\to\test-lab'
prpulse lab-import --lab-dir $labDir 2026-11-24-widget-42-linux-aaaaaaa
prpulse sync
prpulse list --json
prpulse brief 'upstream/widget#42' --json
prpulse lab-list --json
```

The importer takes the upstream repository and PR number from `queue.json`.
It verifies the full commit, tree and test command against the pinned request
under `requests/` and any paired request under the run directory. It accepts
both terminal-result receipt formats and approved corrections with a
`cloud-final-receipt.json`, `request-APPROVED.json`, and
`submission-observation.json`. Import the original run before or in the same
batch as its correction. Reimporting an identical build is safe. A conflicting
build ID rolls back the batch.

The `list --json` and `brief --json` records include `headOid` and `labReceipts`.
Each receipt has the pinned `commit`, `testedCommit` when there is a native
result, `buildId`, `buildUrl`, `buildStatus`, `testStatus`, `failureStage`,
`nativeTestExits`, `counts`, `finishedAt`, and `scope`. The scope has a
profile, known runner and named test files when available, plus fingerprints of
the full command and pinned inputs. Attempts are ordered by completion time.
`latestForScope` identifies the newest attempt for each scope on the synced
head. `previousBuildId` links a correction to the original attempt.

The `lab-list --json` command reads every stored build from an existing database. Consumers join that export to their current GitHub snapshot by PR and head. The command works without a GitHub sync and leaves the database in place.

After a new `sync`, earlier-head receipts stay in SQLite and disappear from the
current PR view. A setup or source failure has an unknown native test result.
Lab evidence covers its selected suite. GitHub CI and review classifications
continue to use GitHub data.

## Classifications

1. `NEEDS_REWORK`: `CHANGES_REQUESTED` review decision or unresolved review threads
2. `MERGE_CONFLICT`: `CONFLICTING` mergeable state or `DIRTY` merge state
3. `CI_RED`: One or more failing checks in `statusCheckRollup`
4. `READY`: Approved (or clean merge state), non-draft, and no failing or pending checks
5. `WAITING`: Drafts, pending CI, or awaiting review

## Development

```bash
node --test
```

## License

MIT
