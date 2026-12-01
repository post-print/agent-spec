import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { workerExecPath } from "../worker-node.js";

const dirs: string[] = [];
function binDir(withNode: boolean): string {
	const dir = mkdtempSync(join(tmpdir(), "worker-node-"));
	dirs.push(dir);
	if (withNode) writeFileSync(join(dir, process.platform === "win32" ? "node.exe" : "node"), "");
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("workerExecPath", () => {
	test("keeps this process's binary while it exists", () => {
		const path = binDir(true);
		expect(workerExecPath(process.execPath, path)).toBe(process.execPath);
	});

	test("starts from node on PATH after an upgrade deleted this process's binary", () => {
		const deleted = join(binDir(false), "node");
		const empty = binDir(false);
		const installed = binDir(true);
		const found = workerExecPath(deleted, ["", empty, installed].join(delimiter));
		expect(found).toBe(join(installed, process.platform === "win32" ? "node.exe" : "node"));
	});

	test("falls back to the deleted binary when PATH has no node, so the spawn error names it", () => {
		const deleted = join(binDir(false), "node");
		expect(workerExecPath(deleted, binDir(false))).toBe(deleted);
	});
});
