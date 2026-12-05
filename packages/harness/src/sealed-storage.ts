import { readdirSync } from "node:fs";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import process from "node:process";
import {
	type OwnedRootKind,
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
 * Where sealed workspaces live. Not in the temp folder: sandboxes deny it, and a workspace under
 * a denied folder breaks every tool that inspects its path's parent folders, such as `git init`.
 * `/var/tmp` is neither `$TMPDIR` nor `/tmp`; each user gets a private folder there.
 * `AGENT_HARNESS_SEAL_ROOT` overrides it.
 */
export function sealedWorkspaceRoot(env: Record<string, string | undefined> = process.env): string {
	if (env.AGENT_HARNESS_SEAL_ROOT) return env.AGENT_HARNESS_SEAL_ROOT;
	if (process.platform === "win32") return tmpdir();
	return join("/var/tmp", `agent-harness-${userInfo().uid}`);
}

/** Other sealed workspaces that exist now: a sandbox denies them, since their parent stays readable. */
export function siblingSealedWorkspaces(
	ownWorkspace: string,
	root = sealedWorkspaceRoot(),
): string[] {
	try {
		return readdirSync(root, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && entry.name.startsWith(SEALED_WORKSPACE_DIR_PREFIX))
			.map((entry) => join(root, entry.name))
			.filter((path) => !ownWorkspace.startsWith(`${path}/`));
	} catch {
		return [];
	}
}

/**
 * Only versioned harness-owned roots are swept; legacy/unrecognized roots are preserved. Without a
 * root, both the seal root and the temp folder, where older versions sealed, are swept.
 */
export async function recoverSealedWorkspaces(
	options: { temporaryRoot?: string; minimumAgeMs?: number } = {},
): Promise<void> {
	if (options.temporaryRoot) return recoverOwnedRoots(SEALED_ROOT, options);
	for (const temporaryRoot of [sealedWorkspaceRoot(), tmpdir()])
		await recoverOwnedRoots(SEALED_ROOT, { ...options, temporaryRoot }).catch(() => undefined);
}

/** Allocate an owned temp root. The manifest names no caller path: the agent can read it. */
export async function allocateSealedWorkspace() {
	// Tidying up after an older run must not stop this one.
	await recoverSealedWorkspaces().catch(() => undefined);
	const sealRoot = sealedWorkspaceRoot();
	await mkdir(sealRoot, { recursive: true, mode: 0o700 });
	const root = await mkdtemp(join(sealRoot, SEALED_WORKSPACE_DIR_PREFIX));
	try {
		await writeOwnerManifest(root, SEALED_ROOT);
		const path = join(root, "workspace");
		await mkdir(path);
		return { path, cleanup: () => removeOwnedTree(root) };
	} catch (error) {
		await removeOwnedTree(root);
		throw error;
	}
}
