# prpulse

**Know which of your open pull requests need you, and why, in one command.**

Zero-dependency Node 24 CLI that syncs the GitHub pull requests you authored, classifies what is blocking each one, maps them to local checkouts, and writes a brief a coding agent (or you) can act on.

## The problem

Once you have more than a handful of open pull requests across other people's projects, the GitHub notifications page stops helping. A reviewer asked for a change on one, CI went red on another, a third picked up a merge conflict overnight. Finding out which ones need you means opening each PR in turn. Miss one for a week and a maintainer quietly loses interest.

prpulse asks GitHub once, sorts every open PR into one of five states, and puts the ones that need action at the top. For any single PR, `prpulse brief` collects the unresolved review threads, failing checks and merge state into one page.

For an offline first look at the [Recovery Manager](#recovery-manager), run `node bin/prpulse.js recovery --demo` from this checkout. Only Node.js 24 or newer is required for the demo.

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

## Catch up on one PR

Use `prpulse catch-up 'owner/repo#42'` for one GitHub PR. Add `--json` to any
form for the full commit IDs and reusable evidence. The two offline forms work
without GitHub access.

```powershell
node bin/prpulse.js catch-up --demo
node bin/prpulse.js catch-up --input src/catch-up/demo.json --json
```

```text
REVISE  example/widget#42 | The API changed. Rebasing alone cannot address it.
Outside  example/widget#17 OPEN new reproduction 2026-12-20T11:00:00Z | after PR activity 2026-12-10T09:00:00Z
Proof  demo 2026-12-20T12:00:00Z | OPEN CLEAN | head cccccccccccc base aaaaaaaaaaaa | CI SUCCESS | review APPROVED (0 unresolved)
Gap  The old approach needs review. | Next  Compare the proposed fix with the current API.
```

The live form makes one read-only `gh api graphql` query to github.com with
a 15-second timeout and a 1 MiB response limit. It checks the PR, both tips,
the last commit's CI rollup, up to 50 review threads and 10 closing issues.
It reads only the latest comment time per issue. A newer comment prompts
inspection. Use the offline input to mark a confirmed reproduction.
Partial pages and unresolved reviews on outdated diffs leave gaps. No form
scans a queue, opens SQLite, runs Git, creates jobs or changes a PR.

### Catch-up contract v1

Choose one of `owner/repo#number`, `--input <file>` or `--demo`. Targets and
linked IDs use a number from 1 to 2147483647 with no leading zeros.
To add context offline, take the `snapshot` object from `--json` or copy the
[demo](./src/catch-up/demo.json). Use a local UTF-8 JSON file up to 1 MiB under
the working directory without links. Each object must have unique field names
after decoding JSON escapes. Decisions apply as of the capture time.

Required fields are `schemaVersion` set to `1`, UTC `asOf` and `prs` containing
exactly one [Recovery Manager PR](#prepare-a-snapshot). Use full commit IDs and
UTC times ending in `Z`. The only additional top-level fields are optional.

| Field | Values |
| --- | --- |
| `isDraft`, `mergeStateStatus` | Boolean and one of `CLEAN`, `BEHIND`, `BLOCKED`, `DIRTY`, `DRAFT`, `HAS_HOOKS`, `UNKNOWN`, `UNSTABLE`. |
| `ci` | Object with `headOid` and `state` of `SUCCESS`, `FAILURE`, `ERROR`, `PENDING`, `EXPECTED` or `NONE`. |
| `unresolvedThreads` | Integer from 0 to 50. Omit if incomplete. |
| `issues` | Up to 10 distinct objects with `id`, `state` (`OPEN` or `CLOSED`), `updatedAt` and optional `commentAt`. Set `reproduction` to `true` only for a verified reproduction in that comment. An empty list means none reported. Omission means unknown. |
| `intent` | Object with `headOid`, `baseOid`, `checkedAt` and `kind` of `CURRENT`, `DESIGN_CHANGED`, `API_CHANGED`, `HOLD`, `DECLINED`, `COMPETING_OPEN` or `VERIFIED_REPLACEMENT`. Only `COMPETING_OPEN` requires and accepts `otherPr`, a different PR ID. |

Intent goes stale when either tip differs or PR or issue activity follows
`checkedAt`. Use `VERIFIED_REPLACEMENT` only after confirming the PR's
`supersededBy` commit covers the requirement on that base. PRpulse relies on
this supplied assessment. An open alternative or a commit ID alone cannot
establish replacement.

Exit 0 returns a brief. JSON includes `schemaVersion` 1, `source` (`github`,
`input` or `demo`), `id`, `decision` (`CONTINUE`, `REVISE`, `WAIT`,
`ALREADY_HANDLED` or `UNKNOWN`), text fields `why`, `outside`, `gap` and `next`,
and the input `snapshot`. `newerIssues` lists IDs updated after the PR, newest
first, or `null` for incomplete coverage. `ciState` reports the rollup, `STALE`
for another head or `UNKNOWN` if missing. `intentStatus` is `CURRENT`, `STALE`
or `MISSING`. `CONTINUE` means investigate further. Merge readiness remains
unverified and `shipped` stays `UNKNOWN` even after a merge.

Exit 1 with `--json` writes only `schemaVersion` 1 and `error` with `code` and
`message` to stderr. Codes are `USAGE`, `INPUT_ERROR`, `INVALID_SNAPSHOT`,
`GITHUB_READ`, `GITHUB_RESPONSE` and `CATCH_UP_ERROR`.

## Recovery Manager

Use `recovery` to decide which stalled PRs still warrant work. It reads a versioned
snapshot and prints a ranked queue. It skips GitHub, SQLite and project scans.
No sign-in, network connection or write access to a source repository is needed.

```bash
node bin/prpulse.js recovery --demo
node bin/prpulse.js recovery --input examples/recovery.json --json
```

Both commands use the same [synthetic snapshot](./examples/recovery.json).
Expect four rows. `example/widget#42` comes first with a reported conflict,
a maintainer request and the `parser` test suite. #21 needs an overlap check,
#19 was merged, and #33 has a reported replacement. Only #42 has a job.
The example commit IDs are placeholders. Replace them before simulation.

### Prepare a snapshot

Start in a trusted local directory containing the snapshot and, for simulation,
the clone. The working directory limits what an agent can select with
`--input` and `--repo`. Use exact names, relative or absolute, within that
directory. Links, junctions and network paths are rejected. The bundled
`--demo` works from any directory.

Use a local UTF-8 JSON file up to 1 MiB. Set `schemaVersion` to `1`, `asOf` to
the capture time in UTC and `prs` to an array of up to 100 records. Use UTC
timestamps ending in `Z`. Only the fields below and the optional top-level
`verification` array are accepted. Leave out credentials, raw comments, logs,
local paths and any sensitive command arguments.

| PR fields | Meaning |
| --- | --- |
| `repo`, `number`, `state` | Required. An owner/repository name, positive PR number and `OPEN`, `CLOSED` or `MERGED`. Each repository and number pair must be unique. |
| `baseOid`, `headOid` | Required. Full 40-digit hexadecimal commit IDs for the target tip and PR tip. Branch names, tags and abbreviations cannot serve as pins. |
| `updatedAt` | Required. Last PR activity, at or before `asOf`. |
| `maintainerResponses` | Optional array of `{ "author": "sam", "kind": "REQUESTED_UPDATE", "at": "2026-12-15T09:00:00Z" }`. Use distinct times through `updatedAt`. The newest response wins. Other kinds are `ACKNOWLEDGED` and `DECLINED`. |
| `reviewDecision`, `mergeable` | Optional. Use `CHANGES_REQUESTED`, `APPROVED`, `REVIEW_REQUIRED`, `NONE` or `UNKNOWN` for review and `CONFLICTING`, `MERGEABLE` or `UNKNOWN` for merge state. Missing values mean unknown. |
| `changedFiles`, `upstreamFiles`, `conflictFiles` | Optional arrays of relative Git paths. Compare the common ancestor to the head and base respectively, then record any conflict paths. Use both names of a rename. Omit unknown lists. An empty array explicitly means none. |
| `supersededBy` | Optional full replacement commit ID. Supply only for a confirmed replacement. This remains a snapshot assertion, even during simulation. |

### Read the queue

`--json` returns `schemaVersion`, `asOf`, `mode`, `order`, `failedSimulations` and
`queue`. Each row includes the pins, rank, priority components, reason, evidence,
optional simulation and optional job. The priority numbers are ordering rules.

1. Tier 1 contains `RECOVERABLE_CONFLICT` and `REWORK`. These are the only job candidates.
2. Tier 2 holds `OVERLAP_UNCERTAIN`. Shared paths warrant an intent check even when Git combines both edits cleanly.
3. Tier 3 holds `NEEDS_EVIDENCE` and `SIMULATION_FAILED`. Fill the gaps and rerun.
4. Tier 4 is `CLEAN`. CI, approvals and current merge readiness still need checking.
5. Tier 5 sets aside `LANDED`, `SUPERSEDED`, `NO_CHANGES`, `CLOSED` and `DECLINED`.

Within each tier, requests for updates precede acknowledgements, missing
responses and declines. Review order follows the table above. Ties use newest
maintainer response, newest activity, lowercase repository and numeric PR
number, in that order. Reordering the snapshot leaves ranks unchanged.

### Simulate exact commits locally

For a snapshot covering one repository, point both flags at an explicit mode
and a trusted, complete local clone or bare repository. You need Git supporting
`merge-tree --write-tree --merge-base` and writable temporary storage outside
the source. For a linked worktree, supply its main clone.
PRPulse uses `C:\Program Files\Git\cmd\git.exe` on Windows and `/usr/bin/git`
elsewhere. For a different installation or `GIT_UNAVAILABLE`, set `PRPULSE_GIT`
in the trusted launch environment to the absolute local path of the Git
executable. Simulation skips `PATH` lookup.
Ensure this is the intended repository. PRPulse checks commit objects and
does not consult remotes to authenticate a repository name.

```bash
node bin/prpulse.js recovery --input snapshot.json --repo ./widget --simulate merge --json
node bin/prpulse.js recovery --input snapshot.json --repo ./widget --simulate rebase
```

The file and conflict evidence now comes from the pinned Git objects.
The recorded PR state, review and responses stay visible. A head reachable
from the base has landed. If a nonempty change merges cleanly to the exact
base tree, its net effect is already present. This catches equivalent squash
changes before replay. Otherwise merge mode uses Git's three-way merge.
Rebase mode replays up to 64 linear commits in order, skipping empty results
and reporting the first conflict and stopping commit. This models the tree
changes only. Custom drivers, hooks and interactive rebase choices are excluded.

PRPulse reads the local object store with isolated Git settings. It copies
the required snapshots into a temporary bare repository before writing merge
objects or synthetic replay commits. It never checks out, fetches, pushes,
changes source refs or the index, or runs any command supplied in the input.
The temporary store is removed after each PR. Shallow or alternate-backed
clones, ambiguous merge bases and unsupported paths require manual review.
Limits include 15 seconds per Git step, 4 MiB of text output per step,
64 MiB per snapshot pack and 10,000 paths per list.

### Approve and verify a repair

Every proposed job starts in `AWAITING_APPROVAL`. Confirm the repository,
both pins and requested change before authorizing local work. The suggested
workspace and branch include a digest of repository, PR number, both pins and
strategy. Reserve them exclusively in an isolated clone. Stop if either name
is occupied or a pin has moved. Push, PR changes, closure and integration
require separate approval. The command only prints plans.

Use one `verification` entry per repository with `repo`, `suites` and `fallback`.
Each suite declares an `id`, a `command` argument array and the exact paths it
`covers`. The full fallback needs just an ID and command. PRPulse chooses the
suite covering all changed, conflicting and resulting paths with the fewest
declared paths, breaking ties by ID. If no single suite covers them, start
with the full fallback. Without a profile, `MANUAL` requires a human to select
tests. Treat every suggested argument as untrusted data. Review the suite
again if the repair touches other paths.

When a local merge or rebase stops on a conflict, `resultFiles` is `null`.
An upstream rename may have moved another edit to a different path. The plan
keeps the known paths, marks `verification.pathsComplete` as `false` and requires
the full suite. Without a profile, `MANUAL` holds the job until someone identifies
the full suite. Snapshot-only plans still use the supplied paths.

### Retry safely

- Exit 0 means a report was generated, including any conflicts or holds.
- Exit 1 means the command, input or repository needs correction. With
  `--json`, read `error.code` and `error.message` on stderr. Check the example,
  path and permissions, then rerun the same command.
- Exit 2 preserves the queue on stdout. Inspect each failed row's
  `simulation.error`. For `MISSING_COMMIT`, check both pins against a complete
  local clone. For `UNSUPPORTED_REBASE`, try `--simulate merge`. Failed rows
  never use stale path lists or produce repair jobs.

Run `node --test test/recovery.test.js test/recovery-git.test.js` for an
offline exercise using synthetic snapshots and disposable Git repositories.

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
