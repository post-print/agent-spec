import { expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ownerIsActive, processOwner } from "../process-owner.js";
import {
	allocateSealedWorkspace,
	recoverSealedWorkspaces,
	sealedWorkspaceRoot,
	siblingSealedWorkspaces,
} from "../sealed-storage.js";
import { createSealedWorkspace } from "../sealed-workspace.js";

it("sealed ownership protects live processes and distinguishes PID reuse", async () => {
	const owner = await processOwner();
	expect(await ownerIsActive(owner)).toBe(true);
	if (owner.startedAt)
		expect(await ownerIsActive({ ...owner, startedAt: "different process" })).toBe(false);
});
it("sealed storage cleans normal completion and is idempotent", async () => {
	const sealed = await allocateSealedWorkspace();
	const root = dirname(sealed.path);
	const manifest = JSON.parse(await readFile(join(root, "owner.json"), "utf8"));
	expect(manifest).toMatchObject({ owner: { pid: process.pid } });
	expect(JSON.stringify(manifest)).not.toContain(process.cwd());
	await recoverSealedWorkspaces({ minimumAgeMs: 0 });
	expect(await readdir(sealed.path)).toEqual([]);
	await sealed.cleanup();
	await sealed.cleanup();
	await expect(readdir(root)).rejects.toThrow();
});
it("sealed recovery preserves unknown and young roots and removes only expired dead owners", async () => {
	const root = await mkdtemp(join(tmpdir(), "seal-recovery-"));
	try {
		for (const name of ["legacy", "young", "expired"])
			await mkdir(join(root, `agent-harness-seal-${name}`));
		const manifest = {
			version: 1,
			kind: "agent-harness-sealed-workspace",
			owner: { pid: 999_999 },
		};
		await writeFile(
			join(root, "agent-harness-seal-young", "owner.json"),
			JSON.stringify({ ...manifest, createdAt: new Date().toISOString() }),
		);
		await writeFile(
			join(root, "agent-harness-seal-expired", "owner.json"),
			JSON.stringify({ ...manifest, createdAt: "2020-01-01T00:00:00Z" }),
		);
		await recoverSealedWorkspaces({ temporaryRoot: root });
		expect((await readdir(root)).sort()).toEqual([
			"agent-harness-seal-legacy",
			"agent-harness-seal-young",
		]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
it("setup failure removes the allocated root", async () => {
	const before = new Set(siblingSealedWorkspaces("/none/"));
	await expect(
		createSealedWorkspace({ callerCwd: tmpdir(), workspace: "missing-storage-fixture" }),
	).rejects.toThrow();
	const added = siblingSealedWorkspaces("/none/").filter((path) => !before.has(path));
	expect(added).toEqual([]);
});
it("forced termination leaves a recoverable manifest and recovery removes the owned root", async () => {
	const module = new URL("../sealed-storage.ts", import.meta.url).pathname;
	const script = `const { allocateSealedWorkspace } = await import(${JSON.stringify(module)}); const s = await allocateSealedWorkspace(); console.log(s.path); setInterval(() => {}, 1000);`;
	const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
	try {
		const reader = child.stdout.getReader();
		const chunk = await reader.read();
		const path = new TextDecoder().decode(chunk.value).trim();
		reader.releaseLock();
		child.kill("SIGKILL");
		await child.exited;
		expect(await readdir(path)).toEqual([]);
		await recoverSealedWorkspaces({ minimumAgeMs: 0 });
		await expect(readdir(dirname(path))).rejects.toThrow();
	} finally {
		if (child.exitCode === null) child.kill("SIGKILL");
	}
});

it("a tree with read-only folders is removed every time under Node", () => {
	{
		// Bun's rm does not race; Node's keeps deleting in the background after it fails.
		const module = new URL("../../dist/owned-temp-root.js", import.meta.url).href;
		const script = `
			import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
			import { tmpdir } from "node:os";
			import { join } from "node:path";
			const { removeOwnedTree } = await import(${JSON.stringify(module)});
			for (let round = 0; round < 20; round++) {
				const root = mkdtempSync(join(tmpdir(), "owned-tree-"));
				for (let index = 0; index < 5; index++) {
					const folder = join(root, "locked", String(index));
					mkdirSync(folder, { recursive: true });
					writeFileSync(join(folder, "file"), "x");
					chmodSync(folder, 0o500);
				}
				chmodSync(join(root, "locked"), 0o500);
				await removeOwnedTree(root);
				if (existsSync(root)) throw new Error("left " + root);
			}`;
		const { status, stderr } = spawnSync("node", ["--input-type=module", "-e", script], {
			encoding: "utf8",
		});
		expect(stderr).toBe("");
		expect(status).toBe(0);
	}
});

it("seals outside the temp folder, which sandboxes deny with every folder under it", async () => {
	const sealed = await allocateSealedWorkspace();
	try {
		expect(sealed.path.startsWith(`${sealedWorkspaceRoot()}/`)).toBe(true);
		expect(sealed.path.startsWith(realpathSync(tmpdir()))).toBe(false);
		expect(sealed.path.startsWith(tmpdir())).toBe(false);
	} finally {
		await sealed.cleanup();
	}
});
it("seals in a folder nobody can list, and names the other seals so a sandbox can deny them", async () => {
	const own = await allocateSealedWorkspace();
	const other = await allocateSealedWorkspace();
	try {
		expect(statSync(sealedWorkspaceRoot()).mode & 0o777).toBe(0o300);
		const otherRoot = dirname(other.path);
		expect(siblingSealedWorkspaces(own.path)).toContain(otherRoot);
		expect(siblingSealedWorkspaces(own.path)).not.toContain(dirname(own.path));
		await other.cleanup();
		expect(siblingSealedWorkspaces(own.path)).not.toContain(otherRoot);
	} finally {
		await own.cleanup();
		await other.cleanup();
	}
});
it("never names a run's own seal when the host spells its workspace another way", async () => {
	// macOS hosts report /var/tmp as /private/var/tmp; a link to the seal stands in for that here.
	const own = await allocateSealedWorkspace();
	const links = await mkdtemp(join(tmpdir(), "seal-spelling-"));
	try {
		const link = join(links, "seal");
		await symlink(dirname(own.path), link);
		const spelled = join(link, "workspace");
		expect(realpathSync(spelled)).toBe(realpathSync(own.path));
		expect(siblingSealedWorkspaces(spelled)).not.toContain(dirname(own.path));
	} finally {
		await rm(links, { recursive: true, force: true });
		await own.cleanup();
	}
});

it("lets AGENT_HARNESS_SEAL_ROOT choose the seal folder", () => {
	expect(sealedWorkspaceRoot({ AGENT_HARNESS_SEAL_ROOT: "/srv/seals" })).toBe("/srv/seals");
});
