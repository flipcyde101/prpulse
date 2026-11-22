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
3. `CI_RED`: One or more failing checks in `statusCheckRollup`
4. `READY`: Approved (or clean merge state), non-draft, and no failing or pending checks
5. `WAITING`: Drafts, pending CI, or awaiting review

## Development

```bash
node --test
```

## License

MIT
