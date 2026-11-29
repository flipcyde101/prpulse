# prpulse

**Know which of your open pull requests need you, and why, in one command.**

Zero-dependency Node 24 CLI that syncs the GitHub pull requests you authored, classifies what is blocking each one, maps them to local checkouts, and writes a brief a coding agent (or you) can act on.

## The problem

Once you have more than a handful of open pull requests across other people's projects, the GitHub notifications page stops helping. A reviewer asked for a change on one, CI went red on another, a third picked up a merge conflict overnight. Finding out which ones need you means opening each PR in turn. Miss one for a week and a maintainer quietly loses interest.

prpulse asks GitHub once, sorts every open PR into one of five states, and puts the ones that need action at the top. For any single PR, `prpulse brief` collects the unresolved review threads, failing checks and merge state into one page.

## 30-second quick start

Needs Node.js 24 or newer, `git`, and the GitHub CLI signed in (`gh auth status`). prpulse only reads from GitHub; it never comments, pushes or merges.

```bash
git clone https://github.com/flipcyde101/prpulse
cd prpulse
node bin/prpulse.js sync --projects-dir . --author @me
node bin/prpulse.js list --needs-action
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

## Install

prpulse is not on npm yet. Install it from GitHub:

| How | Command |
|---|---|
| Run from a clone | `git clone https://github.com/flipcyde101/prpulse && node prpulse/bin/prpulse.js --help` |
| Install the `prpulse` command globally from GitHub | `npm install -g github:flipcyde101/prpulse` |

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

Always pass `--projects-dir`: in v0.1.0 its built-in default is a path from the author's own machine. `sync` reads at most 100 open PRs. The cache is a SQLite file at `~/.prpulse/prpulse.db`; override it with `--db <path>` or the `PRPULSE_DB` environment variable.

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

## Changelog

See [CHANGELOG.md](./CHANGELOG.md).

## License

MIT
