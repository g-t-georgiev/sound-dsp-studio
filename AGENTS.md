# Agent guide

Rules for anyone (person or agent) changing this repository. The skills in
`.claude/skills/` (mirrored in `.agents/skills/`) follow them:
`conventional-branch`, `conventional-commits` and `conventional-comments`.

## Branches and pull requests

- Two permanent branches: `dev` (integration, the default branch) and `main` (releases).
- Work branches are named `<type>/<description>` (Conventional Branch): `feature/`, `fix/`, `chore/`, or `hotfix/` for an urgent fix to `main`. No `claude/…` or other agent prefixes.
- Every work branch starts from `origin/dev` and its pull request targets `dev`. It is squash-merged (the `protect-dev` ruleset allows only squash), so the PR title is the one commit that lands and the squash body stays blank.
- Only `hotfix/` starts from `main`.
- `dev` → `main`: a pull request titled `chore: merge dev into main`, merged with a merge commit (the `protect-main` ruleset allows only that) and a blank body.
- After every push to `main`, the `Sync dev` workflow (`.github/workflows/sync-dev.yml`) fast-forwards `dev` to `main`. It never force-pushes; if `dev` has commits `main` lacks (for example after a squash-merged hotfix), it warns and `main` must be merged into `dev` by a pull request.

## Commits

Conventional Commits 1.0.0: `<type>[(scope)][!]: <description>`, imperative, lowercase, no trailing period, at most 72 characters. PR titles use the same format.

Scopes in use:

- `web`: the React/Vite app in `src/`
- `flutter`: the Windows desktop app in `flutter_app/` (Dart)
- `rust`: the Rust audio backend in `flutter_app/rust/`
- `ci`-type changes need no scope; `docs` covers `docs/` and READMEs.

## Reviews

Review comments use Conventional Comments (`issue (blocking): …`, `suggestion (non-blocking): …`).
