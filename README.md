# Syncourse repository mirror control

This public repository contains **only** the GitHub Actions workflow that keeps
every repository owned by `Hayredin950` mirrored to the two private backup
accounts:

- `HayreBuilds/mirror-<source-name>`
- `HayreKhan750/mirror-<source-name>`

## Guarantees

- Every owned repository is included (private, public, forks, and this control
  repository itself); the optional `skip_forks` input skips forks when needed.
- Visibility is preserved: a private source becomes a private mirror and a
  public source becomes a public mirror.
- Actions is disabled on every backup mirror before content is pushed, so
  copied workflows never run in the backup accounts.
- Repositories are compared with `git ls-remote`; unchanged repositories are
  not cloned or pushed. Mismatched repositories are temporarily cloned and
  pushed with `git push --mirror` (force-updated and stale refs removed).
- Logs mask private repository names and never print tokens.

## Why public?

Public repositories use GitHub's standard free Actions runners instead of the
small private-repo included minutes. No source code, no backups and no
credentials are stored in this repository; the three account tokens are stored
only as encrypted Actions repository secrets (`SOURCE_TOKEN`,
`HAYREBUILDS_TOKEN`, `HAYREKHAN750_TOKEN`). Do not add source code or secrets
here, and do not add `pull_request`/`pull_request_target` triggers that could
let outside code run with the workflow. Only the owner has write access.

## Schedule

Runs every 30 minutes and on manual dispatch. A small monthly heartbeat commit
keeps GitHub from disabling the schedule after 60 days of repository
inactivity. Manual test: Actions → "Mirror all Hayredin950 repositories" →
Run workflow → set `only` to one repository name.
