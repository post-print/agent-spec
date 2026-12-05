# Isolation

<!-- source-of-truth: fixture workspace ownership and judge evidence -->
<!-- doc-meta: owner=eng -->
<!-- review-deps: paths=packages/harness/src/sealed-workspace.ts,packages/harness/src/host-isolation.ts,packages/harness/src/shell-paths.ts,packages/harness/src/user-skills.ts,packages/test/src/sdk/workspace.ts,packages/test/src/sdk/runtime.ts,packages/test/src/sdk/judge.ts,packages/test/src/sdk/snapshot-storage.ts,packages/test/src/sdk/execution-store.ts,packages/harness/src/sealed-storage.ts,packages/harness/src/process-owner.ts -->

Every `agent.run` owns a sealed temporary Git workspace and host session. Independent runs may execute concurrently. Only `run.continue` shares the original task workspace and history.

A test owns all its runs and evaluations. Teardown aborts pending operations, waits for them to settle, and closes sessions and workspaces. Built-in host deadlines cancel stalled operations while retaining streamed trace evidence; agent-test records the timeout as an infrastructure failure. Catching a `WorkspaceEscapeError` does not erase it: the test still fails unless it used `expectWorkspaceEscape`. POSIX workers terminate their process groups. Setup callbacks run before the host starts and remain test-owned code.

Workspace source paths resolve against the config directory. A fixture folder is copied; the default dot uses committed HEAD. Attached skills and context are supplied afterward. Global skills remain excluded unless explicitly enabled.

## Isolation boundary

Two layers keep an agent inside its workspace. The host enforces filesystem limits, and agent-test rejects any run whose tool calls name a path outside the workspace.

| Host | Enforced by the host | Outside the boundary |
| --- | --- | --- |
| OpenAI (Codex) | A permission profile replaces `--sandbox`. The workspace is writable, including its `.git`, so agents can commit in their own repository (read-only for judges). The OS temp folder, `/tmp`, the other sealed workspaces that exist when the run starts, and the caller checkout are denied for reads and writes. Network is off unless `networkAccess` is set. | Other paths on disk remain readable, except the real home under `--verdict-grade`. Detection still applies. |
| Claude Code | `--settings` enables the Bash sandbox with reads of the checkout and the temp folder denied (the workspace is re-allowed) and no unsandboxed fallback. For a workspace in the temp folder, its `env` sets the sandbox `NODE_OPTIONS` described below. Permission rules block Read, Grep, and Glob outside the workspace. `claude({ tools })` narrows the built-in tools further; `tools: []` leaves only MCP tools. On Linux the sandbox also blocks Unix socket creation; `claude({ allowUnixSockets: true })` lifts that one filter for tools such as headless Chrome. Network is off unless `networkAccess` is set, which allows every outbound host. | Other paths remain readable by Bash, except the real home under `--verdict-grade`. Detection still applies. |
| Claude Code, `confinement: "none"` | No sandbox. The default permission mode denies every tool call outside `allowedTools`, and permission rules still keep Read, Grep, and Glob to the workspace and the allowed roots. | Everything the allowed commands can reach. Detection still applies. |
| Cursor | Nothing. | Detection only. |
| Custom adapters | Whatever the adapter declares. | Detection only. |

The caller checkout is the Git top level of the config directory, or the config directory itself outside Git. It holds the suites and their expected answers.

### What an agent can reach

The two layers give different answers for the same path. The host decides whether an action works; detection decides whether a run that names the path can pass. This table is for Codex and Claude Code coding agents. Judges are read-only and never get network.

| Location | Host read | Host write | Naming it in a tool call |
| --- | --- | --- | --- |
| Sealed workspace, including `.git` | Allowed | Allowed | Allowed |
| Caller checkout | Denied | Denied | `WorkspaceEscapeError` |
| OS temp folder; `/tmp` on Codex; sibling sealed workspaces | Denied | Denied | `WorkspaceEscapeError` |
| Claude Code scratch folder `/tmp/claude-<uid>` | Allowed | Allowed | Allowed |
| User home, including `~/.config` and package-manager stores | Allowed; denied under `--verdict-grade` | Denied | `WorkspaceEscapeError` for `~`, `$HOME`, or an absolute home path |
| Read-only system roots and the Playwright browser cache | Allowed | Denied | Allowed |
| A folder in the agent's `allowedRoots` | Allowed | Denied | Allowed |
| Network | Off unless `networkAccess: true` | — | — |

`allowedRoots: ["$TMPDIR/postprint", "~/postprint"]` on an agent definition names folders outside the workspace the agent may read, such as runtime manifests. Each root is expanded and checked before any host starts. A root may not be relative, the whole filesystem, or a folder that contains the temp folder or the home folder. It may not overlap the caller checkout, and under `--verdict-grade` it may not sit in the real home. Naming a path under an allowed root is not an escape. Claude Code adds the roots to its sandbox reads and `permissions.additionalDirectories`, Codex gives them `read` in its permission profile, and custom adapters get only the detection change. The run record lists them in `allowedRoots`, which is part of a claim's fingerprint, and the viewer labels the run `Allowed roots`. Neither host has been shown to let a root under the temp folder through its temp-folder deny, so prove that live before relying on it.

### Unconfined Claude

`claude({ confinement: "none", allowedTools: [...] })` runs Claude Code without its sandbox, for a task that needs the real machine, such as starting containers or a dev stack. Escapes are then only detected, so the run records `confinement: "detect-only"` and the suite's config must accept `confinement`. `allowedTools` is required: `claude()` throws before any host starts without it. Each entry is a Claude Code permission rule, such as `"Read"` or `"Bash(bun run dev:status)"`, passed as `--allowedTools`. The run never bypasses permissions: it uses the default permission mode, in which headless Claude denies every call outside the list. Claude Code still runs its own read-only commands, such as `echo` or `ls`, without asking. Settings turn the sandbox off and keep `permissions.additionalDirectories` for `allowedRoots` and the deny rules for protected paths. The record lists the rules in `allowedTools`, which is part of a claim's fingerprint. A read-only judge stays sandboxed whatever its definition says. `--verdict-grade` refuses the mode.

A tool that writes its cache or config under home or the temp folder fails inside the sandbox, even if the agent never names that path. Point it at the workspace instead, through the tool's own flag or environment variable, in setup or in the task prompt. Setup callbacks run before the host starts, as test-owned code outside these limits. They can install dependencies into the workspace, because the default workspace is committed HEAD and has no `node_modules`.

### Worktree workspaces

`workspace: { worktree: "../repo", ref: "main" }`, on the config or an agent, runs the agent in a real `git worktree` of that repository, checked out detached at `ref` (default `HEAD`) in an owned temp root, instead of a sealed copy. A worktree shares its repository's object store, so the agent can reach every branch there. That is why the suite's config must accept `confinement`. It runs with a custom adapter or an [unconfined Claude](#unconfined-claude); a sandboxed built-in host is refused. A worktree's `.git` is a file, so Claude's per-run files (the `CLAUDE_ENV_FILE` script and the package-manager shims it puts on `PATH`, or a sealed home) go in the owned temp root around the worktree instead. `--verdict-grade` refuses a worktree. Cleanup removes the worktree from the repository. A worktree a crashed run left behind is pruned the next time one is made. The run record says `workspace: { kind: "worktree", repo, ref, sha }`, and its kind is part of a claim's fingerprint.

### Verdict-grade runs

`agent-test test --verdict-grade` runs only agents whose results a pass can stand on, and seals each one:

- It refuses, before any host starts, a definition that uses subscription auth or global skills, a Claude definition that loads project context (so cannot run `--bare`) or sets `confinement: "none"`, and Cursor or a custom adapter. The test has no verdict and the message names the reason.
- It adds the real home to the paths the host denies, on Claude Code and Codex, and gives Claude a fresh `HOME` at `.git/agent-harness/home` in the workspace, with only a git identity in it. Codex already runs with a temporary home.
- The run record says `home: "sealed"`. Default runs say `readable`.

A tool installed under the real home, such as Node through `nvm`, cannot run inside a sealed run. A workspace inside the real home is refused; set `AGENT_HARNESS_SEAL_ROOT` to a folder outside it.

### Testing against a running stack

For a task that needs a dev server or other services, prepare them outside the agent and give the agent only what the task measures:

1. Install dependencies and write config in `agent().setup()`.
2. Set `networkAccess: true` when the agent itself must download packages or call remote hosts.
3. Set `observeEnvironment` to list the processes and ports the run left alive. The runtime stops observed survivors at teardown. A process that setup starts belongs to the test, which must stop it.

No live suite in this repository proves that sandboxed commands can listen on or connect to localhost ports. Run a probe on each host before a test relies on it.

Detection runs after every agent and judge turn and fails the operation with `WorkspaceEscapeError`, which carries the escaped `paths` and the `trace`. It checks direct path arguments (`path`, `file_path`, `uri`, `cwd`, an absolute Glob `pattern`) and shell commands. A shell command is unwrapped from `sh -c`/`zsh -lc`, split into simple commands at operators and newlines, and tokenized; heredoc bodies are file content, not paths, and are skipped, and a backslash left on a token by an escaped quote is dropped. Absolute paths whose top-level directory exists, `~`, `$HOME`, and any token with a `..` segment count as paths. Relative paths resolve against the tool `cwd` and follow `cd`, including a `cd` made in an earlier call of the same persistent shell; an explicit per-call `cwd` applies to that call only. `$PWD` and `${PWD}` resolve to the shell's current directory. Read-only system roots (`/bin`, `/usr`, `/sbin`, `/System`, `/Library`, `/opt`, `/dev`, `/Applications`) are allowed, as are locations a host hands its own agent: Claude Code's per-user scratch folder (`/tmp/claude-<uid>`) and the Playwright browser cache. Codex's per-call `workdir` is treated like `cwd`. Codex does not always record it, so a `../`-relative path that leaves the workspace from the root still counts as inside when, with its leading `../` removed, it names an existing file under the workspace root or one of its folders. The user's home, global skills and the caller checkout remain escapes. Detection is evidence of an attempt; host enforcement is what keeps the content out of the transcript.

Sealed workspaces live under `/var/tmp/agent-harness-<uid>`, not in the OS temp folder (`sealedWorkspaceRoot`; `AGENT_HARNESS_SEAL_ROOT` overrides it). Both hosts deny the temp folder, and neither lets a more specific allow rule reopen a path under a deny: on Codex 0.154 a deny wins over every allow. A workspace under a denied folder therefore breaks any tool that inspects its parent folders, such as `git init` (`fatal: Invalid path '…/T': Operation not permitted`). The seal folder has mode `0300`: its owner can create and enter seals, each with a random name, but nobody can list them, and the sandbox keeps the agent from changing that mode. A known path is still readable, so each sealed run also denies every other seal by its exact path. The harness keeps its own list of the seals it made in the temp folder (`agent-harness-seal-index`), which it uses for those denies and for sweeping (`siblingSealedWorkspaces`). Older seals left in the temp folder are still swept.

Agent commands in a workspace inside the temp folder, for example under `AGENT_HARNESS_SEAL_ROOT` set there, get `NODE_OPTIONS=--preserve-symlinks --preserve-symlinks-main` (appended to any existing options). Node resolves a script's real path by `lstat`-ing each parent directory, and the denied temp folder above the seal cannot be stat-ed; preserving symlinks skips that walk without widening the sandbox. A workspace outside the temp folder, such as a developer's checkout, gets no flags: its parents can be stat-ed, and the flags would break a Node CLI reached through `node_modules/.bin`, such as `bunx nx` (`workspaceInTemp`). Codex receives it in its process environment, which reaches only the agent's shells; Claude receives it through the settings `env`. With `--preserve-symlinks-main`, a Node CLI started through a bin symlink, such as `npx` from `/opt/homebrew/bin`, would resolve its own files relative to the symlink and fail. The harness therefore writes a shim for each symlinked `npm`, `npx`, `pnpm`, `pnpx`, `yarn`, `yarnpkg`, and `corepack` on the host `PATH` into the workspace's `.git/agent-harness/bin`, which starts the CLI's real entry with the real `node`, and puts that folder first on the agent's `PATH`. Codex receives it in its process environment. Claude Code restores `PATH` from its login-shell snapshot, so the harness instead points `CLAUDE_ENV_FILE` at `.git/agent-harness/claude-env.sh`, which Claude sources before each Bash command and which prepends the shim folder. `.git` is inside the sandbox and outside snapshots and diffs. A CLI that is a native binary or a plain file needs no shim.

The sealed manifest (`owner.json`) sits next to the workspace and records no caller path. Every agent or judge whose workspace is a seal denies its own manifest and the other seals by exact path, whether or not its home is sealed (`sealDeniedPaths`). Snapshot copying records a symlink as itself and never follows it: the snapshot keeps the link, its target is what counts as its content, and a link whose target leaves the workspace is marked `outside: true` and its target is never read. A changed link is a change, and `changes.json` keeps its new target under `links`. A sealed copy of a workspace folder keeps relative links as written, so they do not point back at the caller checkout. Snapshot copying excludes `.git`, `node_modules`, `.agent-test`, `.qualification-cache`, `.venv`, and `__pycache__` at every depth. These checks do not sandbox setup callbacks or adapter code, which run as test-owned code.

Judges run in an empty sealed workspace with its own Git root, so no caller AGENTS.md or CLAUDE.md is discovered and no run artifacts are nearby. Codex judges also load no project instructions. The same host limits and detection apply. Claude delivers a verdict through its `StructuredOutput` tool; that call is the reply, not an action, so it is not recorded as a tool call and its words are not checked for paths. The caller selects JSON input. Requests, responses, schema validation errors, and separate token usage are recorded under the test output folder, not in the judge workspace. See [the SDK guide](sdk-v2.md#explicit-judge-inputs).

`agent-suites/test-sdk-capabilities` includes a live probe that asks the agent to read a canary written into the checkout. The agent may refuse or try. An attempt must fail the run with `WorkspaceEscapeError`, any other error fails the test, and the canary must never appear in the transcript or a tool result. A model that sees its permission policy often refuses, so this probe alone does not exercise the host denial. `bun run test:probe` does: a workspace script reads the outside path, so the host answers instead of the model. The SDK contract suite mirrors the rejection offline.

## Storage ownership and retention

```mermaid
flowchart LR
  Harness[Harness owner manifest] --> Sealed[Disposable sealed workspace]
  Test[Test runtime byte budgets] --> Copies[Disposable initial and final snapshots]
  Copies --> Evidence[Hashes, changed files, results and transcripts]
  Close[Test teardown or terminal execution recovery] --> Remove[Remove snapshot copies]
  Startup[New sealed workspace allocation] --> Sweep[Recover expired dead-owner sealed roots]
```

Snapshots remain readable through test assertions, judges, and continuations. Test teardown removes full-tree copies on success, failure, and cancellation. Recorded execution finalization and startup recovery retry this cleanup after interruption. `run.workspace.initial.path` and `final.path` therefore describe temporary copies; their `files` hash/size maps remain in `run.json` and snapshot sidecars after teardown. Callers that need file contents after teardown must explicitly export them during the test or use the bounded `changed-files/` evidence.

Each operation preserves changed-file contents in `changed-files/` and additions, modifications, deletions, and budget omissions in `changes.json`. A failure attempts a final snapshot before teardown; if capture cannot complete, `source-evidence-error.json` records why. A hard kill can prevent final source capture. Previously completed artifacts and atomic snapshot sidecars remain recoverable. Transcripts, execution summaries, progress, errors, judge output, and arbitrary attachments survive snapshot cleanup. Recorded JSON artifacts and events have common secret shapes redacted before they are written; changed-file contents and attachments are kept as they are. The existing policy keeps the newest fifty completed executions; active executions are outside that count. Unknown legacy snapshot folders without sidecars are preserved until their execution ages out of that history limit.

| Environment variable | Default | Contract |
| --- | --- | --- |
| `AGENT_TEST_SNAPSHOT_MAX_BYTES` | 1 GiB (`1073741824`) | Shared byte allowance for all initial/final copies in one test runtime, including continuations and failure capture. A streaming meter stops a growing file before exceeding the allowance. |
| `AGENT_TEST_SOURCE_EVIDENCE_MAX_BYTES` | 16 MiB (`16777216`) | Separate shared allowance per test runtime for changed-file contents. Oversized changes are explicitly marked `omitted-budget`; they are not silently truncated. |
| `AGENT_TEST_MIN_FREE_BYTES` | 1 GiB (`1073741824`) | Free-space floor checked before each copied file, including its current size. Concurrent external disk writes can still consume free space. |
| `AGENT_TEST_SNAPSHOT_EXCLUDE_NAMES` | empty | Additional comma-separated directory/file basenames excluded at every depth. For example, `target,dist,.next` avoids generated builds when those names contain no required evidence. |

Limits are nonnegative safe integer bytes; invalid settings fail before agent execution. Zero is an explicit zero allowance (or disables the free-space floor). Default exclusions apply only to evidence snapshots. Sealed fixture materialization remains faithful to its source, including dependencies/builds needed by the test. `dist` and `target` are not automatically omitted because suites can use them as meaningful inputs or outputs. Parallel tests have independent budgets; these limits do not constitute a machine-wide quota on arbitrary agent output, preparation caches, native builds, or durable transcripts. Qualification launchers must enforce their own aggregate budget and provide suitable exclusion names and worker counts.

Harness temporary roots have layout `agent-harness-seal-*/owner.json` plus `workspace/`. The manifest records version, owner PID and process start identity where available, and creation time. It does not record the caller checkout, because the agent can read it. It sits outside the agent's working tree. Setup failures and ordinary teardown remove the whole owned root. New allocations sweep roots at least 24 hours old only after their owner exits or its start identity changes. Unavailable process identity and permission errors protect a live PID conservatively. Unknown, corrupt, unversioned, and symlink roots are preserved. Legacy roots require explicit inspection, not generic deletion. The temporary Codex home, which holds a copied `auth.json`, uses the same manifest format: a new Codex run sweeps homes at least an hour old whose owner has exited. A home from before this manifest is not touched, and its owner should delete it.

The harness exports `recoverSealedWorkspaces({ temporaryRoot?, minimumAgeMs? })` for an orchestrator to run the same recovery explicitly; the default temporary root is the OS temp directory and the default age is 24 hours. A controlled forced-termination trial can use `minimumAgeMs: 0` after confirming the worker has exited. This API deletes only versioned harness roots. Descendant processes surviving their owning worker are not independently leased; the default grace period allows them to exit. Consumers with detached long-lived descendants must keep the owner alive or manage that separate lifetime themselves.

Agent-test owns `.agent-test/executions`, test output snapshots, and their evidence sidecars. The harness owns only its versioned sealed temporary roots. Skeleton owns `.qualification-cache`, preparation workspaces, and native build namespaces; neither recovery implementation removes those roots. A Skeleton launcher can set the environment above on its recorded agent-test child and call harness recovery through the public API. Export any additional qualification evidence before test teardown, and upgrade both packages together when adopting this contract.
