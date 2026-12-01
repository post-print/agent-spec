import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

/**
 * The Node binary that starts a session worker: this process's own binary while it exists. A
 * package manager upgrade, such as `brew upgrade node`, can delete that file while a
 * long-running process such as a dev server still runs on it. Then the worker starts from the
 * first `node` on `PATH`, so the next session works without a restart. It is resolved for each
 * worker, so a retry after an upgrade finds the new binary.
 */
export function workerExecPath(
	execPath: string = process.execPath,
	path: string = process.env.PATH ?? "",
): string {
	if (existsSync(execPath)) return execPath;
	for (const dir of path.split(delimiter)) {
		if (!dir) continue;
		const candidate = join(dir, process.platform === "win32" ? "node.exe" : "node");
		if (existsSync(candidate)) return candidate;
	}
	return execPath;
}
