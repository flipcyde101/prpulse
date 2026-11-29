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

## License

MIT
