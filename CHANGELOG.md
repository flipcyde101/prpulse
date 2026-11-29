# Changelog

All notable changes to prpulse are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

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

[Unreleased]: https://github.com/flipcyde101/prpulse/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/flipcyde101/prpulse/releases/tag/v0.1.0
