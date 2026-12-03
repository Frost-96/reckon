## Agent skills

### Issue tracker

Issues live in GitHub Issues for `Frost-96/reckon` (via the `gh` CLI). See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### Dev environment

Before running tests, starting a compose stack, running scenarios, or adding a migration, read `docs/agents/dev-environment.md`.

## Code comments

TypeScript in this repo has no comments: the code is the only source of truth. Carry intent in names, types and tests; put lasting reasons in `docs/adr/` and domain terms in `GLOSSARY.md`. `#` comments in YAML and shell files stay.
