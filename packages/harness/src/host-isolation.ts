import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, sep } from "node:path";
import { OWNER_MANIFEST } from "./owned-temp-root.js";
import { SEALED_WORKSPACE_DIR_PREFIX, siblingSealedWorkspaces } from "./sealed-storage.js";

/**
 * Host-enforced filesystem limits for one agent or reviewer session. The workspace stays
 * readable (and writable unless read-only); the shared temp folder, which holds sibling
 * sealed workspaces, and every protected path (the caller checkout) are denied.
 */
export interface HostIsolation {
	cwd: string;
	readOnly: boolean;
	protectedPaths: readonly string[];
	networkAccess?: boolean;
	/** Claude only: let sandboxed commands create Unix sockets, which headless Chrome needs. */
	allowUnixSockets?: boolean;
	/** Folders outside the workspace the agent may read, already checked by `resolveAllowedRoots`. */
	allowedRoots?: readonly string[];
}

/**
 * Node resolves a script's real path by `lstat`-ing every parent directory, and the sealed
 * workspace's parents (the denied temp folder) cannot be stat-ed. Preserving symlinks skips that
 * walk, so `node script.mjs` runs inside the workspace without widening the sandbox. It also
 * breaks package-manager CLIs reached through a bin symlink; `writeNodeCliShims` shims those.
 */
const WHITESPACE = /\s+/;
export const SANDBOX_NODE_OPTIONS = ["--preserve-symlinks", "--preserve-symlinks-main"];

function realOrSame(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/**
 * Whether the workspace lies in the temp folder, whose parents the sandbox denies. Only there do
 * commands need the symlink flags. A checkout elsewhere keeps Node's usual resolution, so a CLI
 * reached through `node_modules/.bin`, such as `bunx nx`, still finds its own modules.
 */
export function workspaceInTemp(cwd: string): boolean {
	const temp = realOrSame(tmpdir());
	const workspace = realOrSame(cwd);
	return workspace === temp || workspace.startsWith(`${temp}${sep}`);
}

/** `NODE_OPTIONS` for commands run inside a sealed workspace, keeping any existing options. */
export function sandboxNodeOptions(existing?: string): string {
	const current = (existing ?? "").split(WHITESPACE).filter(Boolean);
	return [...current, ...SANDBOX_NODE_OPTIONS.filter((flag) => !current.includes(flag))].join(" ");
}

/**
 * Package-manager CLIs that install as a bin symlink to a JavaScript entry. With
 * `--preserve-symlinks-main` Node resolves that entry's relative imports from the symlink's
 * folder (`/opt/homebrew/bin/../lib/cli.js`), so `npm` and `npx` fail inside a sealed workspace.
 */
const SYMLINKED_NODE_CLIS = ["npm", "npx", "pnpm", "pnpx", "yarn", "yarnpkg", "corepack"];

function onPath(name: string, dirs: readonly string[]): string | null {
	for (const dir of dirs) {
		const candidate = join(dir, name);
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

const NODE_SCRIPT_EXTENSION = /\.[cm]?js$/;
const NODE_SHEBANG = /^#!.*\bnode\b/;

function isNodeScript(path: string): boolean {
	if (NODE_SCRIPT_EXTENSION.test(path)) return true;
	try {
		return NODE_SHEBANG.test(readFileSync(path, "utf8").slice(0, 128));
	} catch {
		return false;
	}
}

const SINGLE_QUOTE = /'/g;

function shellQuote(value: string): string {
	return `'${value.replace(SINGLE_QUOTE, "'\\''")}'`;
}

/** The symlinked Node CLI's real entry, or null when it needs no shim. */
function symlinkedNodeEntry(candidate: string): string | null {
	if (!lstatSync(candidate).isSymbolicLink()) return null;
	const entry = realpathSync(candidate);
	return isNodeScript(entry) ? entry : null;
}

/**
 * Where a run's own files go (shims, env file, sealed home), out of snapshots and diffs: the
 * workspace's `.git` folder, which the sandbox lets commands read. A worktree's `.git` is a file,
 * so its files go in the owned temp root around it instead, which only an unsandboxed run reads.
 * Null when the workspace has no `.git`, or its `.git` is a file outside an owned root.
 */
export function harnessFilesDir(cwd: string): string | null {
	const git = join(cwd, ".git");
	if (!existsSync(git)) return null;
	if (statSync(git).isDirectory()) return join(git, "agent-harness");
	const ownedRoot = dirname(cwd);
	return existsSync(join(ownedRoot, OWNER_MANIFEST)) ? join(ownedRoot, "agent-harness") : null;
}

/**
 * Write shims that start each symlinked package-manager CLI from its real path, and return
 * their folder, in the run's own files. Null when there is nothing to shim: nowhere to put
 * them, no `node` on `PATH`, or no symlinked CLI.
 */
function writeNodeCliShims(cwd: string, path: string): string | null {
	const dirs = path.split(delimiter).filter(Boolean);
	const nodeBin = onPath("node", dirs);
	const filesDir = harnessFilesDir(cwd);
	if (!(filesDir && nodeBin)) return null;
	const node = realpathSync(nodeBin);
	const shimDir = join(filesDir, "bin");
	let written = 0;
	for (const name of SYMLINKED_NODE_CLIS) {
		const candidate = onPath(name, dirs);
		const entry = candidate ? symlinkedNodeEntry(candidate) : null;
		if (!entry) continue;
		mkdirSync(shimDir, { recursive: true });
		writeFileSync(
			join(shimDir, name),
			`#!/bin/sh\nexec ${shellQuote(node)} ${shellQuote(entry)} "$@"\n`,
			{ mode: 0o755 },
		);
		written++;
	}
	return written > 0 ? shimDir : null;
}

/** Codex: the `PATH` sealed commands get with the shims first, or null when nothing needs one. */
export function prepareSandboxPath(cwd: string, path = process.env.PATH ?? ""): string | null {
	const shimDir = writeNodeCliShims(cwd, path);
	return shimDir ? [shimDir, ...path.split(delimiter).filter(Boolean)].join(delimiter) : null;
}

/**
 * Claude: a `CLAUDE_ENV_FILE` script that puts the shims first. Claude Code restores `PATH`
 * from its login-shell snapshot, so neither the spawn environment nor settings `env` can set
 * it; the env file is sourced before each Bash command, after the snapshot. Null when nothing
 * needs a shim.
 */
export function prepareClaudeEnvFile(cwd: string, path = process.env.PATH ?? ""): string | null {
	const shimDir = writeNodeCliShims(cwd, path);
	if (!shimDir) return null;
	const envFile = join(dirname(shimDir), "claude-env.sh");
	writeFileSync(envFile, `export PATH=${shellQuote(shimDir)}:"$PATH"\n`);
	return envFile;
}

/**
 * A HOME for a sealed run: in the run's own files, which the sandbox allows and snapshots
 * leave out, with only the git identity a commit needs. The real home stays unread.
 */
export function prepareSealedHome(cwd: string): string {
	const home = join(harnessFilesDir(cwd) ?? join(cwd, ".git", "agent-harness"), "home");
	mkdirSync(home, { recursive: true });
	writeFileSync(
		join(home, ".gitconfig"),
		"[user]\n\tname = agent-test\n\temail = agent-test@localhost\n",
	);
	return home;
}
/** The real home joins the paths an agent may not read, unless the workspace lies inside it. */
export function sealedProtectedPaths(cwd: string, protectedPaths: readonly string[]): string[] {
	const home = homedir();
	if (cwd === home || cwd.startsWith(`${home}/`))
		throw new Error(
			`A sealed home needs a workspace outside ${home}; set TMPDIR to a folder outside it`,
		);
	return [...protectedPaths, home];
}

/**
 * Paths a sealed workspace's sandbox denies besides its protected paths: every other seal, and
 * its own seal manifest beside the workspace. The temp-folder deny used to hide both; the seal
 * folder outside the temp folder does not, so they are denied by path. Any agent or judge whose
 * workspace is a seal gets them, whether or not its home is sealed.
 */
export function sealDeniedPaths(cwd: string): string[] {
	const seal = dirname(cwd);
	if (!basename(seal).startsWith(SEALED_WORKSPACE_DIR_PREFIX)) return [];
	const manifest = join(seal, OWNER_MANIFEST);
	return [...siblingSealedWorkspaces(cwd), ...(existsSync(manifest) ? [manifest] : [])];
}

/** Everything the host sandbox denies for this isolation. */
function deniedPaths(isolation: HostIsolation): string[] {
	return uniquePaths([...isolation.protectedPaths, ...sealDeniedPaths(isolation.cwd)]);
}

/** Codex permission profile name installed for every harness run. */
export const CODEX_PERMISSION_PROFILE = "agent_test";

/** TOML basic string literal. */
export function tomlString(value: string): string {
	return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
function uniquePaths(paths: readonly string[]): string[] {
	const expanded = paths.flatMap((path) => {
		try {
			return [path, realpathSync(path)];
		} catch {
			return [path];
		}
	});
	return [...new Set(expanded)];
}

/**
 * `-c` overrides that select a Codex permission profile. Profiles replace `--sandbox`:
 * Codex ignores `default_permissions` when a legacy sandbox mode is also set.
 */
export function codexPermissionArgs(isolation: HostIsolation): string[] {
	const profile = `permissions.${CODEX_PERMISSION_PROFILE}`;
	const workspaceAccess = isolation.readOnly ? "read" : "write";
	const denied = deniedPaths(isolation).map((path) => `${tomlString(path)}="deny"`);
	const filesystem = [
		'":tmpdir"="deny"',
		'":slash_tmp"="deny"',
		...denied,
		...uniquePaths(isolation.allowedRoots ?? []).map((path) => `${tomlString(path)}="read"`),
		// Codex keeps `.git` read-only inside writable roots; agents must be able to commit in
		// their own throwaway repository.
		`":workspace_roots"={"."="${workspaceAccess}"${isolation.readOnly ? "" : ',".git"="write"'}}`,
	];
	const args = [
		"-c",
		`default_permissions="${CODEX_PERMISSION_PROFILE}"`,
		"-c",
		`${profile}.extends="${isolation.readOnly ? ":read-only" : ":workspace"}"`,
		"-c",
		`${profile}.filesystem={${filesystem.join(",")}}`,
	];
	if (!isolation.readOnly && isolation.networkAccess === true)
		args.push("-c", `${profile}.network.enabled=true`);
	return args;
}

function claudeSandboxNetwork(isolation: HostIsolation) {
	const network = {
		...(isolation.allowUnixSockets === true ? { allowAllUnixSockets: true } : {}),
		// The sandbox denies outbound hosts by default; a cold-start task may need to install packages.
		...(isolation.networkAccess === true ? { allowedDomains: ["*"] } : {}),
	};
	return Object.keys(network).length > 0 ? { network } : {};
}

/**
 * `--settings` JSON for an unconfined Claude Code run: no sandbox, so commands reach the real
 * machine. Permission rules still keep the Read, Grep and Glob tools to the working directory and
 * the allowed roots, and out of protected paths.
 */
export function claudeUnconfinedSettings(isolation: HostIsolation): string {
	const protectedPaths = uniquePaths(isolation.protectedPaths);
	return JSON.stringify({
		sandbox: { enabled: false },
		permissions: {
			blockReadsOutsideWorkingDirectories: true,
			...(isolation.allowedRoots?.length
				? { additionalDirectories: uniquePaths(isolation.allowedRoots) }
				: {}),
			deny: protectedPaths.map((path) => `Read(/${path}/**)`),
		},
	});
}

/**
 * `--settings` JSON for Claude Code. The Bash sandbox blocks shell reads; permission
 * rules block Read/Grep/Glob outside the working directory and inside protected paths.
 */
export function claudeIsolationSettings(isolation: HostIsolation): string {
	const protectedPaths = deniedPaths(isolation);
	return JSON.stringify({
		sandbox: {
			enabled: true,
			failIfUnavailable: true,
			allowUnsandboxedCommands: false,
			// On Linux the sandbox's seccomp filter blocks Unix socket creation, which kills
			// Chrome at startup. Opting in drops only that filter; the filesystem limits stay.
			...claudeSandboxNetwork(isolation),
			filesystem: {
				denyRead: [...protectedPaths, ...uniquePaths([tmpdir()])],
				allowRead: uniquePaths([isolation.cwd, ...(isolation.allowedRoots ?? [])]),
			},
		},
		...(workspaceInTemp(isolation.cwd) ? { env: { NODE_OPTIONS: sandboxNodeOptions() } } : {}),
		permissions: {
			blockReadsOutsideWorkingDirectories: true,
			...(isolation.allowedRoots?.length
				? { additionalDirectories: uniquePaths(isolation.allowedRoots) }
				: {}),
			deny: protectedPaths.map((path) => `Read(/${path}/**)`),
		},
	});
}
