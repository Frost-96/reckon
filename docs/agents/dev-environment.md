# Dev environment

Conventions the scripts and configs don't show. Commands and their flags: `package.json`, `compose.yaml`, and `pnpm scenario` / `pnpm dataset` (each prints its usage on a bad argument).

## The shared PostgreSQL

One container, `reckon-postgres-1` (compose project `reckon`), serves every checkout and worktree. Each test file creates and drops its own databases on it (`createTestDatabase`), so test runs from parallel worktrees share it safely.

- `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm db:up` and `pnpm check` are safe from any checkout. `db:up` passes `--no-recreate`: it starts the container if it is stopped and leaves a running one as it is.
- A change to the `postgres` service in `compose.yaml` reaches the container only through `docker compose up -d postgres`, which recreates it under every test run using it. A changed init script (`docker/postgres/init/`) also needs `docker compose down -v`, since the image runs it only on an empty volume. Do either only when nothing else is using the container.
- `pnpm db:migrate` applies the current checkout's migrations to the shared `execution` and `business` databases, so run it from `main` only. Tests don't need it.
- When the database cannot be reached, `pnpm test` stops before any test with `Start Docker, then run pnpm db:up`.

## Full stacks: a compose project each

`pnpm dev` and `pnpm experiment` run in the project `reckon`, so from a worktree their plain `up` recreates the shared PostgreSQL. In a worktree, start a project of your own, with every variable different from the other running stacks:

```sh
export APP_IMAGE_TAG=<name> POSTGRES_PORT=<port> API_PORT=<port> BUSINESS_MOCK_PORT=<port> WEB_PORT=<port>
docker compose -p <name> --profile experiment up --build --detach --wait
```

`pnpm scenario` finds the stack through the same variables, so run it from that shell. When you are done, run `docker compose -p <name> --profile experiment down -v`, then `docker image rm reckon-app:<name>`. A project whose volume predates an init-script change or a regenerated migration needs that `down -v` before its next `up`.

Demo controls (`/demo/...` on the experiment profile's task API) drop write responses and change business state on the stack's one business mock, whatever task they name. Demo in a project of its own, such as `-p reckon-demo`, never in one running experiment scenarios.

`pnpm test:scenarios` starts and tears down a project of its own on free ports, so it is safe from any checkout. It builds the image and takes minutes, so it stays out of CI.

## Experiments

`pnpm experiment:run` starts compose projects of its own (`reckon-experiment-<id>`, plus `-2`… for `--stacks`), on free ports unless `--project` and the port variables name them, so it is safe from any checkout. It runs the matrix, records every run in the first stack's execution database, writes `experiment-results/<id>.{json,md}` (ignored by git), tears the extra stacks down, and leaves the first running so its task API serves `GET /experiments/<id>`; it prints the command that tears it down. `--down` tears everything down at the end. The full replay matrix is about a thousand runs: narrow it with `--condition`, `--arm` and `--scenario` while developing. `--model real` spends money, so run it only where an issue allows (see below).

## Real model runs and recordings

`DASHSCOPE_API_KEY` is the only credential: the maintainer keeps it in the repo root's `.env` (ignored by git and by the image build). Compose hands it to the experiment executors; `pnpm scenario --real-model` refuses to start without it in its own environment, so load it into that shell first (`set -a; . ./.env; set +a`). Every real model call costs money against the spend cap (see `GLOSSARY.md`): run only what the issue at hand allows.

- A real model run records each call's raw chunks in the execution database. `pnpm recording export <runId> <file>` writes them out as a recording file.
- `pnpm scenario <scenario.json> --replay <file>` replays one; it calls no model and needs no key. A request the recording lacks voids the run: the command reports it and exits with 3.
- Never put the key, or request headers, in a recording, a fixture, a log or a PR.

## Migrations

The execution database's migrations live in `packages/kernel`; the business database's in `apps/business-mock`. Each migration's `snapshot.json` names its parents in `prevIds`, so the migrations form a tree. drizzle-kit 1.0 accepts sibling migrations on one parent, and the migrator also applies a sibling that arrives later with an earlier timestamp. Branches developed in parallel each run `pnpm --filter <package> db:generate` and merge their migrations as they are.

- After `db:generate`, run `pnpm format`: the generated `snapshot.json` fails `biome ci`.
- Each package's `src/db/migrations.test.ts` runs `drizzle-kit check`. It fails when sibling migrations change the same object, and when `schema.ts` has changes that no migration covers. To fix either, follow the drizzle-kit message in the failure.

## main

`main` takes changes only through pull requests, and only when CI's `check` job (`.github/workflows/ci.yml`) passes. This applies to admins too, and force pushes are blocked.
