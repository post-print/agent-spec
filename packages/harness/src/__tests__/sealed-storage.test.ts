import { expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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
	const sealRoot = sealedWorkspaceRoot();
	await mkdir(sealRoot, { recursive: true });
	const before = new Set(await readdir(sealRoot));
	await expect(
		createSealedWorkspace({ callerCwd: tmpdir(), workspace: "missing-storage-fixture" }),
	).rejects.toThrow();
	const added = (await readdir(sealRoot)).filter(
		(name) => name.startsWith("agent-harness-seal-") && !before.has(name),
	);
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
it("names the other sealed workspaces so a sandbox can deny them", async () => {
	const root = await mkdtemp(join(tmpdir(), "seal-siblings-"));
	try {
		for (const name of ["agent-harness-seal-own", "agent-harness-seal-other", "unrelated"])
			await mkdir(join(root, name, "workspace"), { recursive: true });
		const own = join(root, "agent-harness-seal-own", "workspace");
		expect(siblingSealedWorkspaces(own, root)).toEqual([join(root, "agent-harness-seal-other")]);
		expect(siblingSealedWorkspaces(own, join(root, "missing"))).toEqual([]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
it("lets AGENT_HARNESS_SEAL_ROOT choose the seal folder", () => {
	expect(sealedWorkspaceRoot({ AGENT_HARNESS_SEAL_ROOT: "/srv/seals" })).toBe("/srv/seals");
});
