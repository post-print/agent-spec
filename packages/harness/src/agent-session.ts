import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { AgentCapabilities, AgentDefinition, AgentEvent } from "./agent-definition.js";
import {
	AgentInfrastructureError,
	AgentOutcomeError,
	AgentSessionCancelledError,
	isAgentInfrastructureCode,
} from "./agent-error.js";
import { type HostConditions, hostConditions } from "./host-conditions.js";
import { redactedTail } from "./host-failure.js";
import type { AgentTrace } from "./types.js";
import { workerExecPath } from "./worker-node.js";

export interface HarnessSession {
	capabilities: AgentCapabilities;
	/** Settles independently of the session, so a slow host version query never delays a run. */
	conditions: Promise<HostConditions>;
	run(prompt: string, onEvent?: (event: AgentEvent) => void): Promise<AgentTrace>;
	close(): Promise<void>;
}
interface SessionInput {
	agent: AgentDefinition;
	workspace: string;
	signal: AbortSignal;
	readOnly?: boolean;
	/** Absolute paths built-in hosts deny to the session (the caller checkout). */
	protectedPaths?: readonly string[];
	/** JSON Schema the host should hold its reply to, where it can. */
	outputSchema?: object;
}
class SessionWorker {
	private readonly child = fork(fileURLToPath(new URL("./agent-worker.js", import.meta.url)), [], {
		stdio: ["ignore", "ignore", "pipe", "ipc"],
		execPath: workerExecPath(),
		detached: process.platform !== "win32",
		execArgv: [],
		env: { ...process.env, AGENT_HARNESS_SESSION_WORKER: "1" },
	});
	private readonly exited: Promise<void>;
	private stderr = "";
	private pending?: { resolve(value: unknown): void; reject(error: Error): void };
	private listener?: (event: AgentEvent) => void;
	private closed = false;
	private busy = false;
	private closing?: Promise<void>;
	constructor(private readonly input: SessionInput) {
		this.exited = new Promise((resolve) => {
			this.child.once("exit", () => resolve());
			this.child.once("error", () => resolve());
		});
		this.child.stderr?.on("data", (chunk) => {
			this.stderr = (this.stderr + chunk).slice(-8192);
		});
		this.child.on("message", (raw) => this.receive(raw));
		this.child.on("error", (error) => this.fail(error));
		this.child.on("exit", (code, signal) => {
			this.closed = true;
			// A crashed worker cannot stop its host, which shares the worker's process group.
			this.kill();
			this.fail(
				new AgentInfrastructureError(
					`Agent worker exited (${signal ?? code}): ${redactedTail(this.stderr)}`,
					"worker_crash",
				),
			);
		});
		input.signal.addEventListener("abort", this.abort, { once: true });
		if (input.signal.aborted) this.abort();
	}
	private fail(error: Error) {
		this.pending?.reject(error);
		this.pending = undefined;
	}
	private receive(raw: unknown) {
		const message = raw as { type: string; value: unknown; error?: unknown };
		if (message.type === "event") {
			try {
				this.listener?.(message.value as AgentEvent);
			} catch (error) {
				this.fail(error as Error);
				this.abort();
			}
		} else if (message.type === "error") this.fail(workerError(message.error));
		else {
			this.pending?.resolve(message.value);
			this.pending = undefined;
		}
	}
	private request(message: object): Promise<unknown> {
		return new Promise((resolve, reject) => {
			if (this.closed) {
				reject(new Error("Agent session is closed"));
				return;
			}
			this.pending = { resolve, reject };
			this.child.send(message, (error) => {
				if (error) this.fail(error);
			});
		});
	}
	private kill = () => {
		if (!this.child.pid) return;
		try {
			if (process.platform === "win32") this.child.kill("SIGKILL");
			else process.kill(-this.child.pid, "SIGKILL");
		} catch {
			/* Already exited. */
		}
	};
	private abort = () => {
		this.closed = true;
		this.fail(new AgentSessionCancelledError());
		try {
			if (this.child.pid && process.platform !== "win32") process.kill(-this.child.pid, "SIGTERM");
			else this.child.kill("SIGTERM");
		} catch {
			/* Already exited. */
		}
		setTimeout(this.kill, 500).unref();
	};
	async initialize(): Promise<HarnessSession> {
		try {
			const { agent, workspace, readOnly, protectedPaths, outputSchema } = this.input;
			const capabilities = (await this.request({
				type: "init",
				value: {
					agent,
					workspace,
					readOnly: readOnly === true,
					protectedPaths: protectedPaths ?? [],
					outputSchema,
				},
			})) as AgentCapabilities;
			return {
				capabilities,
				conditions: hostConditions(agent, readOnly === true),
				run: (prompt, onEvent) => this.run(prompt, onEvent),
				close: () => this.close(),
			};
		} catch (error) {
			this.input.signal.removeEventListener("abort", this.abort);
			this.kill();
			await this.exited;
			throw error;
		}
	}
	private async run(prompt: string, onEvent?: (event: AgentEvent) => void): Promise<AgentTrace> {
		this.input.signal.throwIfAborted();
		if (this.busy)
			throw new Error("Overlapping runs on one session are not supported; use variants");
		this.busy = true;
		this.listener = onEvent;
		try {
			return (await this.request({ type: "run", value: prompt })) as AgentTrace;
		} finally {
			this.busy = false;
			this.listener = undefined;
		}
	}
	private close(): Promise<void> {
		this.closing ??= this.dispose();
		return this.closing;
	}
	private async dispose() {
		this.input.signal.removeEventListener("abort", this.abort);
		if (this.closed) {
			await this.exited;
			return;
		}
		if (this.busy) {
			this.abort();
			await this.exited;
			return;
		}
		const timer = setTimeout(this.kill, 2000);
		try {
			await this.request({ type: "close" });
		} finally {
			clearTimeout(timer);
			this.kill();
			this.closed = true;
			await this.exited;
		}
	}
}

function workerError(raw: unknown): Error {
	if (typeof raw === "string") return new Error(raw);
	if (!raw || typeof raw !== "object") return new Error("Agent worker failed");
	const value = raw as Record<string, unknown>;
	const message = typeof value.message === "string" ? value.message : "Agent worker failed";
	if (value.kind === "infrastructure" && isAgentInfrastructureCode(value.code))
		return new AgentInfrastructureError(
			message,
			value.code,
			typeof value.timeoutMs === "number" ? value.timeoutMs : undefined,
		);
	if (value.name === "AgentOutcomeError") return new AgentOutcomeError(message);
	const error = new Error(message);
	if (typeof value.name === "string") error.name = value.name;
	return error;
}
/** Each session owns a worker and all mutable host state within it. */
export function createAgentSession(input: SessionInput): Promise<HarnessSession> {
	input.signal.throwIfAborted();
	return new SessionWorker(input).initialize();
}
