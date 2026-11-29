# Launch post draft (not sent)

Status: DRAFT. Nothing here has been posted. Posting needs the owner's approval.
Do not post until the release blockers in the pull request that added this file are settled.

## Channel 1: Hacker News (Show HN)

**Title:** Show HN: Prpulse - see which of your open PRs need you, from the terminal

**Body:**

I contribute to a lot of open-source projects, and at some point I had about a hundred pull requests open at once. GitHub's own views could not tell me the one thing I needed each morning: which of these are waiting on me?

prpulse is a small CLI that answers that. `prpulse sync` reads your open PRs through the GitHub CLI and sorts each into one of five states: needs rework (a reviewer asked for changes or left unresolved threads), merge conflict, CI red, ready, or waiting on someone else. `prpulse list --needs-action` shows only the ones where the next move is yours.

`prpulse brief <pr>` then gathers everything about one PR (unresolved review threads with file and line, failing checks, merge state, the local checkout if you have one) into a single page. I hand that page to a coding agent as the task description, or just read it myself.

It is read-only against GitHub, has no dependencies beyond Node 24 and `gh`, and keeps its cache in a local SQLite file.

Limits: it reads up to 100 open PRs per sync, a sync of that size takes a minute or two, and the list shows what was true at the last sync, so refresh before acting.

Repo: https://github.com/flipcyde101/prpulse (MIT)

## Channel 2: r/opensource (short form)

**Title:** A CLI that tells you which of your open PRs are waiting on you

First three paragraphs plus the repo link.

## Channel 3: LinkedIn (portfolio angle)

Being a good open-source contributor is mostly follow-through: answering the review, fixing the red check, rebasing the stale branch. prpulse is the tool I built to keep that follow-through honest across a hundred open pull requests. Open source, MIT: https://github.com/flipcyde101/prpulse

## Before posting

- Fix the built-in `--projects-dir` default so it does not point at the author's machine.
- Land the pending classification work and tag a release.
- Decide whether to publish to npm so the quick start can be `npx prpulse`.
