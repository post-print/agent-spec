import { afterEach, describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
	claudeIsolationSettings,
	codexPermissionArgs,
	harnessFilesDir,
	prepareClaudeEnvFile,
	prepareSandboxPath,
	prepareSealedHome,
	sandboxNodeOptions,
	sealDeniedPaths,
	sealedProtectedPaths,
	workspaceInTemp,
} from "../host-isolation.js";
import { OWNER_MANIFEST } from "../owned-temp-root.js";

it("claudeIsolationSettings › sandboxes Bash and blocks file tools outside the workspace", () => {
	const settings = JSON.parse(
		claudeIsolationSettings({
			cwd: "/tmp/seal/workspace",
			readOnly: false,
			protectedPaths: ["/repo/checkout"],
		}),
	);
	expect(settings.sandbox).toMatchObject({
		enabled: true,
		failIfUnavailable: true,
		allowUnsandboxedCommands: false,
	});
	expect(settings.sandbox.filesystem.denyRead).toContain("/repo/checkout");
	expect(settings.sandbox.filesystem.denyRead).toContain(realpathSync(tmpdir()));
	expect(settings.sandbox.filesystem.allowRead).toContain("/tmp/seal/workspace");
	expect(settings.permissions).toEqual({
		blockReadsOutsideWorkingDirectories: true,
		deny: ["Read(//repo/checkout/**)"],
	});
});

it("codexPermissionArgs › keeps the temp folder denied and lets agents commit in their workspace", () => {
	const args = codexPermissionArgs({
		cwd: "/tmp/seal/workspace",
		readOnly: false,
		protectedPaths: ["/repo/checkout"],
	});
	const filesystem = args.find((arg) => arg.includes(".filesystem=")) ?? "";
	expect(filesystem).toContain('":tmpdir"="deny"');
	expect(filesystem).toContain('"/repo/checkout"="deny"');
	expect(filesystem).toContain('":workspace_roots"={"."="write",".git"="write"}');
});

it("codexPermissionArgs › read-only reviewers get no .git write", () => {
	const args = codexPermissionArgs({
		cwd: "/tmp/seal/workspace",
		readOnly: true,
		protectedPaths: [],
	});
	const filesystem = args.find((arg) => arg.includes(".filesystem=")) ?? "";
	expect(filesystem).toContain('":workspace_roots"={"."="read"}');
	expect(filesystem).not.toContain(".git");
});

it("sandboxNodeOptions › adds the symlink flags once and keeps existing options", () => {
	expect(sandboxNodeOptions()).toBe("--preserve-symlinks --preserve-symlinks-main");
	expect(sandboxNodeOptions("--max-old-space-size=4096 --preserve-symlinks")).toBe(
		"--max-old-space-size=4096 --preserve-symlinks --preserve-symlinks-main",
	);
});

it("claudeIsolationSettings › passes the sandbox Node options to commands in a temp workspace", () => {
	const cwd = join(tmpdir(), "seal", "workspace");
	const settings = JSON.parse(
		claudeIsolationSettings({ cwd, readOnly: false, protectedPaths: [] }),
	);
	expect(settings.env).toEqual({ NODE_OPTIONS: "--preserve-symlinks --preserve-symlinks-main" });
});

it("claudeIsolationSettings › leaves Node's resolution alone for a checkout outside temp", () => {
	const cwd = join(homedir(), "checkout");
	expect(workspaceInTemp(cwd)).toBe(false);
	const settings = JSON.parse(
		claudeIsolationSettings({ cwd, readOnly: false, protectedPaths: [] }),
	);
	expect(settings.env).toBeUndefined();
});

it("workspaceInTemp › is true for the temp folder and below it only", () => {
	expect(workspaceInTemp(join(tmpdir(), "seal", "workspace"))).toBe(true);
	expect(workspaceInTemp(`${tmpdir()}-sibling`)).toBe(false);
});

it("claudeIsolationSettings › allows Unix sockets only when asked", () => {
	const settings = (allowUnixSockets?: boolean) =>
		JSON.parse(
			claudeIsolationSettings({
				cwd: "/tmp/seal/workspace",
				readOnly: false,
				protectedPaths: [],
				allowUnixSockets,
			}),
		).sandbox;
	expect(settings().network).toBeUndefined();
	expect(settings(true).network).toEqual({ allowAllUnixSockets: true });
	expect(settings(true).filesystem.allowRead).toContain("/tmp/seal/workspace");
});

const sandboxPathRoots: string[] = [];

/** A fake toolchain: a native `node`, an npm-style symlinked `npx`, and a plain script. */
function setupToolchain(): { workspace: string; bin: string } {
	const root = mkdtempSync(join(tmpdir(), "sandbox-path-"));
	sandboxPathRoots.push(root);
	const bin = join(root, "bin");
	const lib = join(root, "lib", "npm", "bin");
	const workspace = join(root, "workspace");
	mkdirSync(bin, { recursive: true });
	mkdirSync(lib, { recursive: true });
	mkdirSync(join(workspace, ".git"), { recursive: true });
	writeFileSync(join(bin, "node"), "#!/bin/sh\n", { mode: 0o755 });
	writeFileSync(join(lib, "npx-cli.js"), "#!/usr/bin/env node\n");
	symlinkSync(join(lib, "npx-cli.js"), join(bin, "npx"));
	writeFileSync(join(bin, "yarn"), "#!/bin/sh\n", { mode: 0o755 });
	return { workspace, bin };
}

describe("prepareSandboxPath", () => {
	afterEach(() => {
		for (const root of sandboxPathRoots.splice(0)) rmSync(root, { recursive: true, force: true });
	});

	it("shims symlinked Node CLIs from their real path, first on PATH", () => {
		const { workspace, bin } = setupToolchain();
		const shimDir = join(workspace, ".git", "agent-harness", "bin");
		expect(prepareSandboxPath(workspace, `${bin}:/usr/bin`)).toBe(`${shimDir}:${bin}:/usr/bin`);
		const shim = readFileSync(join(shimDir, "npx"), "utf8");
		expect(shim).toBe(
			`#!/bin/sh\nexec '${realpathSync(join(bin, "node"))}' '${realpathSync(join(bin, "npx"))}' "$@"\n`,
		);
		expect(existsSync(join(shimDir, "yarn"))).toBe(false);
	});

	it("is null when there is nothing to shim", () => {
		const { workspace, bin } = setupToolchain();
		rmSync(join(bin, "npx"));
		expect(prepareSandboxPath(workspace, bin)).toBeNull();
		expect(prepareSandboxPath(join(workspace, "missing"), bin)).toBeNull();
		expect(prepareSandboxPath(workspace, "/nonexistent")).toBeNull();
	});

	it("gives Claude an env file that puts the shims first", () => {
		const { workspace, bin } = setupToolchain();
		const envFile = prepareClaudeEnvFile(workspace, `${bin}:/usr/bin`);
		expect(envFile).toBe(join(workspace, ".git", "agent-harness", "claude-env.sh"));
		expect(readFileSync(envFile ?? "", "utf8")).toBe(
			`export PATH='${join(workspace, ".git", "agent-harness", "bin")}':"$PATH"\n`,
		);
		rmSync(join(bin, "npx"));
		expect(prepareClaudeEnvFile(join(workspace, "missing"), bin)).toBeNull();
	});

	it("keeps a worktree's run files in the owned root around it, never beside a foreign one", () => {
		const { workspace, bin } = setupToolchain();
		rmSync(join(workspace, ".git"), { recursive: true });
		writeFileSync(join(workspace, ".git"), "gitdir: /repo/.git/worktrees/run\n");
		expect(harnessFilesDir(workspace)).toBeNull();
		expect(prepareClaudeEnvFile(workspace, bin)).toBeNull();
		const root = join(workspace, "..");
		writeFileSync(join(root, OWNER_MANIFEST), "{}");
		const files = join(root, "agent-harness");
		expect(harnessFilesDir(workspace)).toBe(files);
		expect(prepareClaudeEnvFile(workspace, bin)).toBe(join(files, "claude-env.sh"));
		expect(existsSync(join(files, "bin", "npx"))).toBe(true);
		expect(prepareSealedHome(workspace)).toBe(join(files, "home"));
	});
});

it("a sealed workspace's sandbox denies its own seal manifest, sealed home or not", () => {
	const parent = mkdtempSync(join(tmpdir(), "seal-manifest-"));
	try {
		const seal = join(parent, "agent-harness-seal-test");
		const cwd = join(seal, "workspace");
		mkdirSync(cwd, { recursive: true });
		expect(sealDeniedPaths(cwd)).not.toContain(join(seal, OWNER_MANIFEST));
		writeFileSync(join(seal, OWNER_MANIFEST), "{}");
		expect(sealDeniedPaths(cwd)).toContain(join(seal, OWNER_MANIFEST));
		const args = codexPermissionArgs({ cwd, readOnly: false, protectedPaths: [] }).join(" ");
		expect(args).toContain(`${JSON.stringify(join(seal, OWNER_MANIFEST))}="deny"`);
		const settings = JSON.parse(
			claudeIsolationSettings({ cwd, readOnly: false, protectedPaths: [] }),
		);
		expect(settings.sandbox.filesystem.denyRead).toContain(join(seal, OWNER_MANIFEST));
		expect(sealDeniedPaths(join(parent, "plain", "workspace"))).toEqual([]);
	} finally {
		rmSync(parent, { recursive: true, force: true });
	}
});

describe("a sealed home", () => {
	it("denies the real home to the agent and gives it a fresh one with a git identity", () => {
		const cwd = mkdtempSync(join(tmpdir(), "sealed-home-"));
		try {
			const denied = sealedProtectedPaths(cwd, ["/checkout"]);
			expect(denied).toEqual(["/checkout", homedir()]);
			const settings = JSON.parse(
				claudeIsolationSettings({ cwd, readOnly: false, protectedPaths: denied }),
			);
			expect(settings.sandbox.filesystem.denyRead).toContain(homedir());
			const home = prepareSealedHome(cwd);
			expect(home).toBe(join(cwd, ".git", "agent-harness", "home"));
			expect(readFileSync(join(home, ".gitconfig"), "utf8")).toContain(
				"email = agent-test@localhost",
			);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
	it("refuses a workspace inside the home it would deny", () => {
		expect(() => sealedProtectedPaths(join(homedir(), "work"), [])).toThrow("outside");
	});
});
