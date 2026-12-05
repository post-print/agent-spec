import { mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { basename, join } from "node:path";
import process from "node:process";
import {
	type OwnedRootKind,
	recoverOwnedPaths,
	recoverOwnedRoots,
	removeOwnedTree,
	writeOwnerManifest,
} from "./owned-temp-root.js";

export const SEALED_WORKSPACE_DIR_PREFIX = "agent-harness-seal-";
const SEALED_ROOT: OwnedRootKind = {
	prefix: SEALED_WORKSPACE_DIR_PREFIX,
	kind: "agent-harness-sealed-workspace",
};

/**
 * The seal folder's mode: its owner may create and enter seals but not list them, so an agent
 * cannot find another seal's random name. The sandbox keeps the agent from changing it.
 */
const SEAL_ROOT_MODE = 0o300;

/**
 * Where sealed workspaces live. Not in the temp folder: sandboxes deny it, and a workspace under
 * a denied folder breaks every tool that inspects its path's parent folders, such as `git init`.
 * `/var/tmp` is neither `$TMPDIR` nor `/tmp`; each user gets a folder there that nobody can list.
 * `AGENT_HARNESS_SEAL_ROOT` overrides it.
 */
export function sealedWorkspaceRoot(env: Record<string, string | undefined> = process.env): string {
	if (env.AGENT_HARNESS_SEAL_ROOT) return env.AGENT_HARNESS_SEAL_ROOT;
	if (process.platform === "win32") return tmpdir();
	return join("/var/tmp", `agent-harness-${userInfo().uid}`);
}

/**
 * The harness's own list of the seals it made, since the seal folder cannot be listed. It sits in
 * the temp folder, which sandboxes deny: one file per seal, holding the seal's path.
 */
function sealIndex(): string {
	return join(tmpdir(), "agent-harness-seal-index");
}

function indexedSeals(): string[] {
	try {
		return readdirSync(sealIndex()).map((name) => readFileSync(join(sealIndex(), name), "utf8"));
	} catch {
		return [];
	}
}

async function unindex(paths: readonly string[]): Promise<void> {
	for (const path of paths) await rm(join(sealIndex(), basename(path)), { force: true });
}

/**
 * Other sealed workspaces that exist now. A sandbox denies each one by path: their names cannot be
 * listed, but a path that is known can still be read.
 */
export function siblingSealedWorkspaces(ownWorkspace: string): string[] {
	// A host can report the workspace by another spelling, such as /private/var on macOS; a seal
	// is compared by its real path, or it would deny itself.
	const own = `${realOrSelf(ownWorkspace)}/`;
	return indexedSeals().filter((path) => !own.startsWith(`${realOrSelf(path)}/`));
}

function realOrSelf(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/**
 * Only versioned harness-owned roots are swept; legacy/unrecognized roots are preserved. Without a
 * root, the indexed seals and the temp folder, where older versions sealed, are swept.
 */
export async function recoverSealedWorkspaces(
	options: { temporaryRoot?: string; minimumAgeMs?: number } = {},
): Promise<void> {
	if (options.temporaryRoot) return recoverOwnedRoots(SEALED_ROOT, options);
	await unindex(await recoverOwnedPaths(SEALED_ROOT, indexedSeals(), options.minimumAgeMs));
	await recoverOwnedRoots(SEALED_ROOT, options).catch(() => undefined);
}

async function createSealRoot(): Promise<string> {
	const sealRoot = sealedWorkspaceRoot();
	await mkdir(sealRoot, { recursive: true });
	await chmod(sealRoot, SEAL_ROOT_MODE);
	mkdirSync(sealIndex(), { recursive: true, mode: 0o700 });
	return sealRoot;
}

/** Allocate an owned temp root. The manifest names no caller path: the agent can read it. */
export async function allocateSealedWorkspace() {
	// Tidying up after an older run must not stop this one.
	await recoverSealedWorkspaces().catch(() => undefined);
	const sealRoot = await createSealRoot();
	const root = await mkdtemp(join(sealRoot, SEALED_WORKSPACE_DIR_PREFIX));
	const remove = async () => {
		await removeOwnedTree(root);
		await unindex([root]);
	};
	try {
		await writeFile(join(sealIndex(), basename(root)), root);
		await writeOwnerManifest(root, SEALED_ROOT);
		const path = join(root, "workspace");
		await mkdir(path);
		return { path, cleanup: remove };
	} catch (error) {
		await remove();
		throw error;
	}
}
