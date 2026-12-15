# Changelog

All notable changes to prpulse are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- `recovery` ranks an offline PR snapshot, explains overlap and supersession, and suggests isolated repair plans. Try `recovery --demo` or opt in to local merge and rebase simulations with pinned commits.

### Changed
- README documents installing from npm and uses it in the quick start.

## [0.2.0] - 2026-11-29

Stricter readiness and evidence completeness.

### Changed
- `READY` is stricter. A PR is `READY` only when GitHub reports `MERGEABLE` and `CLEAN`, it is not a draft, the review decision is `APPROVED` or absent, and check and review thread evidence is complete for the PR head. Anything less is `WAITING`, with a reason.
- `CANCELLED` and `STALE` check conclusions count as failing. `EXPECTED` status contexts count as pending. Checks reported for a commit other than the PR head are ignored.
- Cached `READY` rows from earlier syncs, which lack evidence details, load as `WAITING` until the next `sync`. Lab receipts still join to them by head commit.
- `brief` suggestions no longer print `git checkout` or `git rebase` commands. They ask you to confirm the PR head, remotes and current merge requirements on GitHub first.
- `list` starts with, and `brief` includes, the cached snapshot time and a note that the data is not live.

### Added
- `sync` reads the PR state, the head repository and the commit the checks belong to, plus page info for checks, review threads and thread comments. It warns when the 100-PR search limit is reached or a PR has incomplete evidence, and skips PRs that closed or merged between the search and the detail fetch.
- Checkout matching prefers a local checkout whose `HEAD` equals the PR head commit (`exact-head`), then branch names (`branch-name-only`), then any clone of the base or head repository (`repository-only`). The match kind is shown in `list` (`CHECKOUT MATCH`) and `brief`.
- `list` shows an `EVIDENCE` column (`complete` or `partial/unknown`). `brief` and `--json` output include `pendingChecks`, `checksComplete`, `reviewThreadsComplete`, `evidenceIssues`, `branches.headRepo`, `branches.headOid`, `branches.localHeadOid` and `branches.checkoutMatch`.
- `.gitattributes` normalizes line endings to LF.

### Kept from 0.1.0
- The portable `--projects-dir` default, `lab-import`, `lab-list` and `actions-evidence` are unchanged. The top-level `headOid` in stored records and in `brief` stays where those commands read it; the new evidence details are stored next to it in the existing JSON column, so no schema migration is needed.

## [0.1.0] - 2026-11-29

First public release.

### Added
- `prpulse sync`: fetches the open pull requests for an author through the GitHub CLI, scans a folder for matching local checkouts, and caches the result in `node:sqlite`.
- Classification of each PR as `NEEDS_REWORK`, `MERGE_CONFLICT`, `CI_RED`, `READY` or `WAITING`, with reasons.
- `prpulse list`, with `--needs-action` and `--json`.
- `prpulse brief <pr>`: a text or JSON brief with merge state, failing checks, unresolved review threads and suggested next steps.
- `--db` and `PRPULSE_DB` to choose the cache file.

### Since the first commit on main

#### Fixed
- `sync --projects-dir` no longer defaults to a folder on the author's machine. It now uses `PRPULSE_PROJECTS_DIR` when set, otherwise the current directory.

#### Changed
- README leads with the problem and a quick start with recorded output, and documents install from GitHub, the `--projects-dir` default, the 100-PR sync limit and the cache location.
- `package.json` now declares `repository`, `homepage`, `bugs` and a `files` list.

#### Added
- This changelog and a launch post draft (`docs/launch-draft.md`).
- `lab-import`, `lab-list` and `actions-evidence` (merged from `work/factory-exact-ci-20261128`, which includes `work/factory-receipt-readback`).

[Unreleased]: https://github.com/flipcyde101/prpulse/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/flipcyde101/prpulse/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/flipcyde101/prpulse/releases/tag/v0.1.0
