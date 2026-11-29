# prpulse

**Know which of your open pull requests need you, and why, in one command.**

Zero-dependency Node 24 CLI that syncs the GitHub pull requests you authored, classifies what is blocking each one, maps them to local checkouts, and writes a brief a coding agent (or you) can act on.

## The problem

Once you have more than a handful of open pull requests across other people's projects, the GitHub notifications page stops helping. A reviewer asked for a change on one, CI went red on another, a third picked up a merge conflict overnight. Finding out which ones need you means opening each PR in turn. Miss one for a week and a maintainer quietly loses interest.

prpulse asks GitHub once, sorts every open PR into one of five states, and puts the ones that need action at the top. For any single PR, `prpulse brief` collects the unresolved review threads, failing checks and merge state into one page.

## 30-second quick start

Needs Node.js 24 or newer, `git`, and the GitHub CLI signed in (`gh auth status`). prpulse only reads from GitHub; it never comments, pushes or merges.

```bash
npm install -g prpulse
prpulse sync --projects-dir . --author @me
prpulse list --needs-action
```

Real output from v0.1.0 on an account with 100 open PRs (Windows 11, Node 24.19). The repository names and PR numbers below were replaced with placeholders; everything else is as printed:

```text
$ node bin/prpulse.js sync --projects-dir . --author @me
Synced 100 open PR(s) across 0 local checkout(s).
Classifications: READY=17, WAITING=48, CI_RED=8, MERGE_CONFLICT=18, NEEDS_REWORK=9

$ node bin/prpulse.js list --needs-action
PR      REPO                 CLASSIFICATION  LOCAL PATH  URL
------  -------------------  --------------  ----------  ------------------------------------------
#101    owner-a/project-a    NEEDS_REWORK    -           https://github.com/owner-a/project-a/pull/101
#202    owner-b/project-b    NEEDS_REWORK    -           https://github.com/owner-b/project-b/pull/202
#303    owner-c/project-c    MERGE_CONFLICT  -           https://github.com/owner-c/project-c/pull/303
```

That sync took about 100 seconds for 100 PRs, because it reads checks and review threads for each one. A smaller account finishes much faster. Then get the detail for one PR:

```text
$ node bin/prpulse.js brief owner-a/project-a#101
# PR Brief: owner-a/project-a#101
Title: fix(box-plot): detect marks hidden after CSS animations
Classification: NEEDS_REWORK
Reasons: 4 unresolved review thread(s)

## Merge & Review State
Mergeable: MERGEABLE (state: BEHIND)
Review Decision: NONE

## Failing Checks (0)
None

## Unresolved Review Threads (4)
1. scripts/verify-box-plot.py:1134
   - @review-bot: (comment text)
...
## Suggested Next Steps
1. Clone owner-a/project-a locally (no local checkout matched)
2. Switch to PR branch: git checkout work/box-plot-animation-487
3. Address 4 unresolved review thread(s) and reply/resolve after fixing
```

(Brief trimmed: URL, branch lines and the review comment bodies are omitted, and names are placeholders.)

The output above was recorded with v0.1.0. Since 0.2.0, `list` prints a `Cached snapshot` line first and adds `LAB TESTS`, `EVIDENCE` and `CHECKOUT MATCH` columns, and `brief` suggests checks to run on GitHub instead of git commands. See [Classifications](#classifications) for the stricter `READY` rule.

## Install

prpulse is published on [npm](https://www.npmjs.com/package/prpulse):

| How | Command |
|---|---|
| Install the `prpulse` command globally from npm | `npm install -g prpulse` |
| Run from a clone | `git clone https://github.com/flipcyde101/prpulse && node prpulse/bin/prpulse.js --help` |
| Install the `prpulse` command globally from the latest GitHub source | `npm install -g github:flipcyde101/prpulse` |

There is nothing to build and there are no dependencies to download.

## Usage

```bash
# Fetch open PRs, scan local checkouts under a folder, and cache the result
prpulse sync --projects-dir ~/code --author @me

# Print the prioritized PR table
prpulse list
prpulse list --needs-action
prpulse list --json

# Generate an agent-ready rework or conflict brief
prpulse brief 42
prpulse brief owner/repo#42
prpulse brief https://github.com/owner/repo/pull/42 --json
```

`--projects-dir` defaults to the `PRPULSE_PROJECTS_DIR` environment variable, or the current directory when that is unset. `sync` reads at most 100 open PRs. The cache is a SQLite file at `~/.prpulse/prpulse.db`; override it with `--db <path>` or the `PRPULSE_DB` environment variable.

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

## GitHub Actions evidence

`lab-import` and `lab-list` remain the only importer. `actions-evidence` is a
separate read-only view of supplied JSON. It makes no network calls, writes
nothing to SQLite, and does not change `list`, `brief` or `lab-list` output.

```powershell
prpulse actions-evidence --input .\actions-evidence.json --db .\prpulse.db --json
```

The input has `schemaVersion: 1`, the exact PR URL in `pr`, the 40-character PR
`head` the evidence was gathered for, and `runs`. Each run has `runId`,
`runAttempt`, `runUrl`, `workflow`, `event`, `status: "completed"`, `conclusion`,
`commit` (the tested SHA), `finishedAt`, an optional `mergeWitness`
(`mergeCommit` and two `parents`), and `suites`. Each suite has `name`,
`profile`, `command` argv, optional `selection` (`full` or `selected`),
`conclusion`, `stages` (`source`, `setup`, `test`), optional `nativeTestExit`
and `counts`. Unknown fields, such as logs or environment data, are rejected
without being echoed.

The PR is found by exact URL in the synced database. `pr.currentness` is
`CURRENT`, `STALE` (the evidence head differs from the synced head) or
`UNKNOWN_HEAD`. Each evidence record keeps `providerConclusion`, `runConclusion`
and `nativeTestExits` as reported (empty means unknown). `relation` is
`EXACT_HEAD`, `MERGE_OF_HEAD` (a tested merge commit whose witness lists the
head as a parent) or `UNRELATED`. A merge commit stays in `commit` and
`testedCommit`, apart from `headCommit`. `exactHeadTested` is true only for a
current, exact-head run with a native test result. `passScope` says whether a
pass covers `SELECTED_ONLY` or the `FULL_SUITE`, and `overlaps` names other
suites that cover the same tests. Their counts are never combined.

## Classifications

1. `NEEDS_REWORK`: `CHANGES_REQUESTED` review decision or unresolved review threads
2. `MERGE_CONFLICT`: `CONFLICTING` mergeable state or `DIRTY` merge state
3. `CI_RED`: One or more failed, cancelled, or stale checks reported on the PR head
4. `READY`: GitHub reports `MERGEABLE` and `CLEAN` for a non-draft PR with complete check and review evidence, no unresolved threads, and no failing or pending checks. The review decision must be `APPROVED` or explicitly absent.
5. `WAITING`: Drafts, pending CI, review requirements, other merge blockers, or incomplete or inconclusive evidence

`sync` uses a bounded GitHub search and reads the first page of checks, review threads, and thread comments. It warns when the search reaches its limit or details are incomplete. Missing pages or checks from a different commit never establish readiness. A failed search or detail request leaves the prior cache in place.

`list` and `brief` show cached results, not live merge guidance. Legacy records still load, but old `READY` classifications need a fresh sync. A checkout marked `exact-head` had a local `HEAD` equal to the GitHub PR head OID when scanned. `branch-name-only`, `repository-only`, and `unverified` are hints, not proof. Refresh and verify the current head and remotes before editing or merging.

## Development

```bash
node --test
```

## Changelog

See [CHANGELOG.md](./CHANGELOG.md).

## License

MIT
