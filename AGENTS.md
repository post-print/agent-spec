# Agent entry (agent-spec)

<!-- source-of-truth: agent cold-start in this repo -->

<!-- doc-meta: owner=eng -->

<!-- review-deps: paths=package.json#scripts,package.json#engines,package.json#packageManager,package.json#devDependencies,package.json#simple-git-hooks,biome.json,skeleton.toml,.github/workflows/test.yml -->

Executable specs for coding-agent behavior. Monorepo packages: `@post-print/agent-harness` and `@post-print/agent-test`.

## Doc routing

1. Local `audit` / `validate` writes `.skeleton/catalog.md` (skipped when `CI=true`).
2. Skim the catalog summaries.
3. For a hit, read only the source-of-truth line / first ~20 lines of that file.
4. Open the full doc only if it is truly relevant.

| Branch | Paper |
| --- | --- |
| TypeScript API, configured agents, judges, comparisons | [docs/sdk-v2.md](docs/sdk-v2.md) |
| Getting started (install, first suite, first live run) | [docs/getting-started.md](docs/getting-started.md) |
| CLI commands, discovery, viewer | [docs/cli.md](docs/cli.md) |
| TypeScript suites, comparisons, MCP | [docs/suites.md](docs/suites.md) |
| Hosts, auth, custom adapters | [docs/hosts.md](docs/hosts.md) |
| Isolation, sealed workspace, debug | [docs/isolation.md](docs/isolation.md) |
| Offline validation and live reliability | [docs/reliability.md](docs/reliability.md) |

## Prerequisites

- Bun: `bun@1.4.0` (`packageManager` in `package.json`)
- Node: `>=22` (`engines.node` in `package.json`, and `.node-version`) for published packages and `agent-test` CLI consumers
- Host-agent runs need host auth. Agent definitions default to subscription. Use `agent-test login` for Cursor SDK auth, `codex login` for OpenAI, or Claude Code login. Explicit API-key auth is `{ type: "api-key", env: "OPENAI_API_KEY" }` on the definition. The CLI does not load `.env`.
- TypeScript suites return named `agent()` and `judge({ prompt, schema })` resources from `describe`; tests receive executable handles. `judge.run({ input })` sees only selected data and reviewer context. Assertions determine acceptance.
- After a host-agent run (`agent-test test`, `test:capabilities`, `test:tour`), ask the user whether to open the results viewer: `node packages/test/dist/cli.js viewer --config <same config>`. Start it only after a yes; it is a long-running localhost server. The CLI prints the same prompt at the end of each run.
- `bun run test`, `bun run test:unit`, and `bun run test:sandbox-safe` do not launch a host agent. Provider-backed capability, tour, matrix, and reliability runs are manual.

## First hour

```bash
bun install
bun run build
bun run test:sandbox-safe
bun run audit:self
node packages/test/dist/cli.js test --list
node packages/test/dist/cli.js viewer
```

The full local check (`bun run check` = lint + typecheck + unit tests + build) needs unrestricted Cursor sandbox permissions (`all`) because some fixtures run `git init` or write `.cursor/` trees under tmp. Prefer `bun run test:sandbox-safe` under the default sandbox (skips those fixtures). Do not treat sandbox `git`/`hooks`/`.cursor` failures as a broken repo.

`bun install` can warn that `simple-git-hooks` cannot write `.git/hooks` under a sandbox. That is safe to ignore or re-run with `all` permissions.

Use `bun run lint` / `bunx biome` (pinned 2.5.14). The policy matches PostPrint applications: all project/types/react/test domains, 40-line functions, cognitive complexity 10, at most three parameters, and no explicit `any` even in tests. Non-null assertions are also errors; the lint script fails on warnings. Root configuration, scripts, and the TypeScript tour are included. Existing legacy violations are not suppressed. A global `biome` on PATH is often older and will fail this repo's config.

Offline product tests:

```bash
bun run test
```

Manual host-agent proof after host login uses `bun run test:capabilities` or `bun run test:tour`. Run `bun run test:probe` after upgrading a host CLI; it also runs the escape battery, and together they calibrate the host for a week. `bun run test:matrix` and `bun run test:reliability` are also manual. `bun run test:sdk:consumer` and `bun run test:mutation` need no host credentials. Pull-request CI does not launch a provider-backed host. The advisory `nightly live proof` workflow (`bun run test:nightly`) does, when its API-key secrets are set, and never gates a merge.

## Validation split

| Change type | Run |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| Docs / `skeleton.toml` / `.skeleton/` | `bun run validate:changed -- <path>` or `bun run audit:self` |
| Synced toolbox skills (`.agents/skills/`, `.claude/skills/`) | skipped — lint in [csark0812/toolbox](https://github.com/csark0812/toolbox) or the owning skill repo |
| TypeScript under `packages/` (scoped) | `bun test <file>` and `bunx biome check <path>`; then `bunx tsc --build` if types changed |
| TypeScript under `packages/` (full) | `bun run test:sandbox-safe` (or `bun run check` with `all` permissions) |
| Viewer e2e (Playwright) | `bunx playwright install chromium` then `bun run test:e2e` |
| Host-agent suite | `bun run test:capabilities` for configured-agent SDK capabilities. Run `test:matrix` and `test:reliability` manually. |

`validate:changed` fails a live coverage-candidate path with no owning paper (`uncovered-changed-path`). A change to a file that a document lists in `review-deps` should change that document in the same commit. Every run (`bun run validate:changed -- --staged`, the pre-commit hook, and `validate:ci`) reports `review-dependency-changed` as a warning; it does not block the commit. If the document is still correct after a full re-read, leave it unchanged.

Open a pull request as a draft, then run `npx --no-install skeleton review prepare --base origin/main` and re-read and update every document it lists. Follow the [skeleton skill](.agents/skills/skeleton/SKILL.md#review-a-pull-request): let every review finish, post the findings as pull request comments, then fix them and record each outcome in its thread. If it names human-review paths (`[review] humanPaths` in `skeleton.toml`), a person must review those changes; do not approve them with an agent review or mark the pull request ready.

## Layout

- `packages/harness` — host-agnostic agent runtime (Cursor, Claude, OpenAI Codex)
- `packages/test` — Playwright-backed named resources, independent tasks, structured judges, viewer, and CLI. Public exports are in `src/sdk/`; JSON execution has been removed.
- `agent-suites/tour/` — TypeScript examples with reusable agent and judge definitions; configured by `agent-test.config.ts`; the cross-host matrix uses `agent-test.matrix.config.ts`.
- `agent-suites/test-sdk-capabilities/` — eleven TypeScript capability tests using the same SDK as the tour.
- `skeleton.toml` — Skeleton scan perimeter, review proof, and coverage
- `.agents/skills/` — project skills (Cursor/Codex); `.claude/skills/` mirrors for Claude Code
- Team skills from [csark0812/toolbox](https://github.com/csark0812/toolbox); lockfile: `skills-lock.json`
