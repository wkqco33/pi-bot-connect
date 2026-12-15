/**
 * Wiring test for the pi adapter.
 *
 * `src/index.ts` is a shell, but a shell can still be wired wrong: wrong event
 * names, a command that is never registered, a config error that never reaches
 * the user. This test drives the real factory with a fake `ExtensionAPI`, so
 * none of those failures need a model, a network, or a bot token to surface.
 *
 * It is intentionally *not* a coverage target — if a branch here needs a test
 * for its logic, that logic belongs in the core.
 */

import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import botConnect from "./index.js";
import { acquireLock } from "./lock.js";
import type { Transport } from "./core/types.js";
import { FakeTransport } from "./transports/fake.js";

interface FakeUi {
	notify(text: string, level?: string): void;
	setStatus(key: string, text: string | undefined): void;
	confirm(title: string, message: string): Promise<boolean>;
}

class FakeCtx {
	readonly cwd: string;
	readonly notifications: Array<{ text: string; level: string }> = [];
	readonly statuses = new Map<string, string | undefined>();
	readonly sessionManager: { getSessionId(): string; getSessionFile(): string | null };
	idle = true;
	aborts = 0;
	/** Answer returned by `ui.confirm`. */
	confirmResult = true;
	readonly confirmCalls: Array<{ title: string; message: string }> = [];

	constructor(cwd: string, sessionId = "session-a") {
		this.cwd = cwd;
		this.sessionManager = {
			getSessionId: () => sessionId,
			getSessionFile: () => null,
		};
		this.ui = {
			notify: (text, level) => {
				this.notifications.push({ text, level: level ?? "info" });
			},
			setStatus: (key, text) => {
				this.statuses.set(key, text);
			},
			confirm: (title, message) => {
				this.confirmCalls.push({ title, message });
				return Promise.resolve(this.confirmResult);
			},
		};
	}

	readonly ui: FakeUi;

	isIdle(): boolean {
		return this.idle;
	}

	abort(): void {
		this.aborts++;
	}

	get lastNotification(): string {
		return this.notifications.at(-1)?.text ?? "";
	}
}

type Handler = (event: Record<string, unknown>, ctx: FakeCtx) => unknown;

interface CommandSpec {
	description?: string;
	handler(args: string, ctx: FakeCtx): unknown;
}

class FakePi {
	readonly handlers = new Map<string, Handler[]>();
	readonly commands = new Map<string, CommandSpec>();
	readonly userMessages: Array<{ text: string; deliverAs?: string }> = [];
	sessionName: string | undefined = "wiring-session";

	on(event: string, handler: Handler): void {
		const list = this.handlers.get(event) ?? [];
		list.push(handler);
		this.handlers.set(event, list);
	}

	registerCommand(name: string, options: CommandSpec): void {
		this.commands.set(name, options);
	}

	getSessionName(): string | undefined {
		return this.sessionName;
	}

	sendUserMessage(text: string, options?: { deliverAs?: string }): void {
		this.userMessages.push(options?.deliverAs === undefined ? { text } : { text, deliverAs: options.deliverAs });
	}

	/** Keyed by an argument substring; unmatched calls report "not a repository". */
	readonly execResults = new Map<string, { stdout: string; code: number }>();
	readonly execCalls: string[][] = [];

	exec(
		command: string,
		args: string[],
	): Promise<{ stdout: string; stderr: string; code: number; killed: boolean }> {
		this.execCalls.push([command, ...args]);
		const key = args.join(" ");
		for (const [pattern, result] of this.execResults) {
			if (key.includes(pattern)) {
				return Promise.resolve({ stdout: result.stdout, stderr: "", code: result.code, killed: false });
			}
		}
		return Promise.resolve({ stdout: "", stderr: "not a git repository", code: 128, killed: false });
	}

	async emit(event: string, payload: Record<string, unknown>, ctx: FakeCtx): Promise<unknown[]> {
		const results: unknown[] = [];
		for (const handler of this.handlers.get(event) ?? []) {
			results.push(await handler(payload, ctx));
		}
		return results;
	}

	async run(args: string, ctx: FakeCtx): Promise<void> {
		const command = this.commands.get([...this.commands.keys()][0] as string);
		if (!command) throw new Error("no command registered");
		await command.handler(args, ctx);
	}
}

type PiLike = Parameters<typeof botConnect>[0];

let dir: string;
let configPath: string;
let stateFile: string;
/** Adapters opened by a test, shut down deterministically before cleanup. */
const cleanups: Array<() => Promise<void>> = [];

/**
 * A developer following the README has this exported. Without this the registry
 * auto-detects it, the adapter tests open a real gateway, and the suite fails on
 * network/lock timing instead of on the code under test.
 */
const originalDiscordToken = process.env.PI_DISCORD_TOKEN;
const originalTelegramToken = process.env.PI_TELEGRAM_TOKEN;

beforeEach(async () => {
	delete process.env.PI_DISCORD_TOKEN;
	delete process.env.PI_TELEGRAM_TOKEN;
	dir = await mkdtemp(join(tmpdir(), "bot-connect-test-"));
	configPath = join(dir, "config.json");
	stateFile = join(dir, "state.json");
});

afterEach(async () => {
	// Shut every adapter down first: the store persists in the background, so
	// removing the directory mid-write races with an in-flight rename.
	for (const cleanup of cleanups.splice(0)) {
		await cleanup().catch(() => undefined);
	}
	delete process.env.PI_BOT_CONNECT_CONFIG;
	delete process.env.PI_BOT_CONNECT_STATE;
	if (originalDiscordToken === undefined) delete process.env.PI_DISCORD_TOKEN;
	else process.env.PI_DISCORD_TOKEN = originalDiscordToken;
	if (originalTelegramToken === undefined) delete process.env.PI_TELEGRAM_TOKEN;
	else process.env.PI_TELEGRAM_TOKEN = originalTelegramToken;
	await rm(dir, { recursive: true, force: true });
});

async function exists(target: string): Promise<boolean> {
	try {
		await stat(target);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

async function start(
	config?: unknown,
	options: { sessionId?: string; transports?: readonly Transport[] } = {},
): Promise<{ pi: FakePi; ctx: FakeCtx }> {
	if (config !== undefined) {
		const content = typeof config === "string" ? config : JSON.stringify(config);
		await writeFile(configPath, content, "utf8");
	}
	// Point discovery at temp files so neither the developer's real global config
	// nor their real pairing state can influence this test.
	process.env.PI_BOT_CONNECT_CONFIG = configPath;
	process.env.PI_BOT_CONNECT_STATE = stateFile;

	const pi = new FakePi();
	const transports = options.transports;
	const deps = transports === undefined
		? undefined
		: { createTransports: () => ({ transports: [...transports], skipped: [], errors: [] }) };
	await botConnect(pi as unknown as PiLike, deps);
	const ctx = new FakeCtx(dir, options.sessionId);
	cleanups.push(async () => {
		await pi.emit("session_shutdown", { reason: "quit" }, ctx);
	});
	await pi.emit("session_start", { reason: "startup" }, ctx);
	return { pi, ctx };
}

describe("adapter — registration", () => {
	it("defaults the local command name to 'connect'", async () => {
		const { pi } = await start();
		expect([...pi.commands.keys()]).toEqual(["connect"]);
	});

	it("honors a configured local command name", async () => {
		const { pi } = await start({ bridge: { localCommand: "bridge-ctl" } });
		expect([...pi.commands.keys()]).toEqual(["bridge-ctl"]);
	});

	it("describes the local command", async () => {
		const { pi } = await start();
		expect(pi.commands.get("connect")?.description).toContain("messenger bridge");
	});

	it("subscribes to every lifecycle event it depends on", async () => {
		const { pi } = await start();
		for (const event of [
			"session_start",
			"session_shutdown",
			"before_agent_start",
			"agent_start",
			"tool_execution_start",
			"tool_execution_end",
			"message_start",
			"message_end",
			"agent_settled",
			"tool_call",
		]) {
			expect(pi.handlers.has(event), `missing handler for ${event}`).toBe(true);
		}
	});
});

describe("adapter — session lifecycle", () => {
	it("reports bridge state in the footer on session_start", async () => {
		const { ctx } = await start();
		expect(ctx.statuses.get("bot-connect")).toBe("bot-connect: no transports");
	});

	it("survives repeated shutdown and restart", async () => {
		const { pi, ctx } = await start();
		await pi.emit("session_shutdown", { reason: "reload" }, ctx);
		await pi.emit("session_shutdown", { reason: "reload" }, ctx);
		await pi.emit("session_start", { reason: "resume" }, ctx);
		expect(ctx.statuses.get("bot-connect")).toBe("bot-connect: no transports");
	});

	it("does not throw when a turn produces no assistant text", async () => {
		const { pi, ctx } = await start();
		await pi.emit("agent_start", {}, ctx);
		await pi.emit("tool_execution_start", { toolName: "bash" }, ctx);
		await pi.emit("tool_execution_end", { toolName: "bash" }, ctx);
		await pi.emit("message_end", { message: { role: "user", content: "hi" } }, ctx);
		await pi.emit("agent_settled", {}, ctx);
		expect(pi.userMessages).toEqual([]);
	});

	it("records the assistant answer without sending it anywhere", async () => {
		const { pi, ctx } = await start();
		await pi.emit("agent_start", {}, ctx);
		await pi.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "done" }] } }, ctx);
		await pi.emit("agent_settled", {}, ctx);
		// No paired conversation exists yet, so nothing may be sent.
		expect(pi.userMessages).toEqual([]);
	});
});

describe("adapter — config diagnostics", () => {
	it("surfaces a config error to the user", async () => {
		const { pi, ctx } = await start({ bridge: { requirePairing: "yes" } });
		const warning = ctx.notifications.find((entry) => entry.level === "warning");
		expect(warning?.text).toContain("run /connect doctor");
		expect(warning?.text).not.toContain("\n");
		await pi.run("doctor", ctx);
		expect(ctx.lastNotification).toContain("requirePairing");
	});

	it("surfaces invalid JSON with the file path", async () => {
		const { pi, ctx } = await start("not json at all{");
		const warning = ctx.notifications.find((entry) => entry.level === "warning");
		expect(warning?.text).toContain("run /connect doctor");
		await pi.run("doctor", ctx);
		expect(ctx.lastNotification).toContain("invalid JSON");
	});

	it("does not warn when a transport is explicitly disabled", async () => {
		const { ctx } = await start({ transports: { discord: { enabled: false } } });
		expect(ctx.notifications.filter((entry) => entry.level === "warning")).toEqual([]);
	});

	it("stays quiet when no config file exists", async () => {
		const { ctx } = await start();
		expect(ctx.notifications.filter((entry) => entry.level === "warning")).toEqual([]);
	});

	it("warns about unknown keys from the loaded config", async () => {
		const { pi, ctx } = await start({ bridge: { loki: true } });
		const warning = ctx.notifications.find((entry) => entry.level === "warning");
		expect(warning?.text).toContain("run /connect doctor");
		await pi.run("doctor", ctx);
		expect(ctx.lastNotification).toContain("bridge.loki: unknown key");
	});
});

describe("adapter — local command surface", () => {
	it("answers bare invocation and 'help' with status", async () => {
		const { pi, ctx } = await start();
		await pi.run("", ctx);
		expect(ctx.lastNotification).toContain("bot-connect status");
		await pi.run("help", ctx);
		expect(ctx.lastNotification).toContain("bot-connect status");
	});

	it("lists the local subcommands", async () => {
		const { pi, ctx } = await start();
		await pi.run("status", ctx);
		expect(ctx.lastNotification).toContain("status|doctor|version|pair|digest|pause|resume|disconnect|config");
	});

	it("points at the available transports when none is configured", async () => {
		const { pi, ctx } = await start();
		await pi.run("status", ctx);
		expect(ctx.lastNotification).toContain("- transports: (none configured)");
		expect(ctx.lastNotification).toContain("Available transports: discord");
	});

	it("explains how to obtain a pairing code when none is pending", async () => {
		const { pi, ctx } = await start();
		await pi.run("pair", ctx);
		expect(ctx.lastNotification).toContain("No pending pairing");
	});

	it("reports paused/resumed conversation counts", async () => {
		const { pi, ctx } = await start();
		await pi.run("pause", ctx);
		expect(ctx.lastNotification).toBe("Paused 0 conversation(s).");
		await pi.run("resume", ctx);
		expect(ctx.lastNotification).toBe("Resumed 0 conversation(s).");
	});

	it("reports revoked pairing counts", async () => {
		const { pi, ctx } = await start();
		await pi.run("disconnect", ctx);
		expect(ctx.lastNotification).toBe("Revoked 0 pairing(s).");
	});

	it("prints the resolved config and no secrets", async () => {
		const { pi, ctx } = await start({ bridge: { localCommand: "connect" } });
		await pi.run("config", ctx);
		expect(ctx.lastNotification).toContain('"localCommand": "connect"');
	});

	it("warns when a digest has nowhere to go", async () => {
		const { pi, ctx } = await start();
		await pi.run("digest", ctx);
		expect(ctx.lastNotification).toContain("No paired conversation");
		expect(ctx.notifications.at(-1)?.level).toBe("warning");
	});

	it("rejects an unknown subcommand instead of silently ignoring it", async () => {
		const { pi, ctx } = await start();
		await pi.run("deploy", ctx);
		expect(ctx.lastNotification).toContain("Unknown subcommand 'deploy'");
		expect(ctx.notifications.at(-1)?.level).toBe("warning");
	});

	it("reports the active session missing after shutdown", async () => {
		const { pi, ctx } = await start();
		await pi.emit("session_shutdown", { reason: "quit" }, ctx);
		await pi.run("status", ctx);
		expect(ctx.lastNotification).toContain("no active session");
	});
});

describe("adapter — doctor", () => {
	it("reports that no transports are registered", async () => {
		const { pi, ctx } = await start();
		await pi.run("doctor", ctx);
		expect(ctx.lastNotification).toContain("- transports: none registered");
	});

	it("reports the session key and the state file", async () => {
		const { pi, ctx } = await start(undefined, { sessionId: "session-xyz" });
		await pi.run("doctor", ctx);
		expect(ctx.lastNotification).toContain("- session key: session-xyz");
		expect(ctx.lastNotification).toContain(stateFile);
		expect(ctx.lastNotification).toContain("(persistent)");
	});

	it("resolves a relative state override so the state file and locks share one directory", async () => {
		const originalCwd = process.cwd();
		const originalConfig = process.env.PI_BOT_CONNECT_CONFIG;
		process.chdir(dir);
		try {
			await writeFile(
				configPath,
				JSON.stringify({ transports: { robo_claw: { enabled: true, port: 50052, host: "127.0.0.1" } } }),
				"utf8",
			);
			process.env.PI_BOT_CONNECT_CONFIG = join(dir, "config.json");
			process.env.PI_BOT_CONNECT_STATE = "relative-state.json";
			await mkdir(join(dir, "locks"), { recursive: true });
			const held = await acquireLock({ path: join(dir, "locks", "robo_claw-50052.lock"), pid: process.pid });
			expect(held.ok).toBe(true);

			const pi = new FakePi();
			await botConnect(pi as unknown as PiLike);
			const ctx = new FakeCtx(dir);
			cleanups.push(async () => {
				await pi.emit("session_shutdown", { reason: "quit" }, ctx);
			});
			await pi.emit("session_start", { reason: "startup" }, ctx);
			await pi.run("doctor", ctx);

			// The lock was found next to the resolved state file, not in ~/.pi.
			expect(ctx.lastNotification).toContain("robo_claw: standby");
			expect(ctx.lastNotification).toContain(join(dir, "relative-state.json"));
			await vi.waitFor(async () => expect(await exists(join(dir, "relative-state.json"))).toBe(true));
			if (held.ok) await held.lock.release();
		} finally {
			process.chdir(originalCwd);
			if (originalConfig === undefined) delete process.env.PI_BOT_CONNECT_CONFIG;
			else process.env.PI_BOT_CONNECT_CONFIG = originalConfig;
		}
	});

	it("is informational when nothing is broken", async () => {
		const { pi, ctx } = await start();
		await pi.run("doctor", ctx);
		expect(ctx.notifications.at(-1)?.level).toBe("info");
	});

	it("tells the user what to check when a transport is down", async () => {
		const { pi, ctx } = await start();
		await pi.run("doctor", ctx);
		expect(ctx.lastNotification).toContain("privileged intents");
		expect(ctx.lastNotification).toContain("no other pi process");
	});
});

describe("adapter — persistence diagnostics", () => {
	it("alerts once and marks doctor unhealthy after a background state write fails", async () => {
		await writeFile(stateFile, JSON.stringify({ version: 1, sessions: { "session-a": { trusted: { "discord:42": 1 } } } }));
		const { pi, ctx } = await start();
		await vi.waitFor(async () => expect((await readFile(stateFile, "utf8")).startsWith("{\n")).toBe(true));
		await rename(stateFile, join(dir, "saved-state.json"));
		await mkdir(stateFile);
		await pi.run("disconnect", ctx);
		await vi.waitFor(() => expect(ctx.notifications.some((entry) => entry.text.includes("state could not be saved"))).toBe(true));
		const warnings = ctx.notifications.filter((entry) => entry.text.includes("state could not be saved"));
		expect(warnings).toHaveLength(1);
		await pi.run("doctor", ctx);
		expect(ctx.lastNotification).toContain("write failed");
		expect(ctx.notifications.at(-1)?.level).toBe("warning");
	});
});

describe("adapter — multi-instance standby", () => {
	/** The adapter puts port locks under `<state dir>/locks`. */
	function heldLock(): string {
		return join(dir, "locks", "robo_claw-50052.lock");
	}

	function roboClawConfig(): unknown {
		return { transports: { robo_claw: { enabled: true, port: 50052, host: "127.0.0.1" } } };
	}

	it("reports a bot owned by another pi process as standby, not as a failure", async () => {
		const held = await acquireLock({ path: heldLock(), pid: process.pid });
		expect(held.ok).toBe(true);
		try {
			const { ctx } = await start(roboClawConfig());
			expect(ctx.notifications.some((entry) => entry.text.includes("standby"))).toBe(false);
			expect(ctx.statuses.get("bot-connect")).toBe("bot-connect: standby (robo_claw)");
		} finally {
			if (held.ok) await held.lock.release();
		}
	});

	it("does not show a startup warning while standing by", async () => {
		const held = await acquireLock({ path: heldLock(), pid: process.pid });
		expect(held.ok).toBe(true);
		try {
			const { ctx } = await start(roboClawConfig());
			expect(ctx.notifications).toEqual([]);
		} finally {
			if (held.ok) await held.lock.release();
		}
	});

	it("shows standby in the footer instead of listing the transport as running", async () => {
		const held = await acquireLock({ path: heldLock(), pid: process.pid });
		expect(held.ok).toBe(true);
		try {
			const { ctx } = await start(roboClawConfig());
			expect(ctx.statuses.get("bot-connect")).toBe("bot-connect: standby (robo_claw)");
		} finally {
			if (held.ok) await held.lock.release();
		}
	});

	it("explains the standby state in doctor without calling it broken", async () => {
		const held = await acquireLock({ path: heldLock(), pid: process.pid });
		expect(held.ok).toBe(true);
		try {
			const { pi, ctx } = await start(roboClawConfig());
			await pi.run("doctor", ctx);
			expect(ctx.lastNotification).toContain("robo_claw: standby — pid");
			expect(ctx.lastNotification).toContain("retrying every 15s");
			expect(ctx.notifications.at(-1)?.level).toBe("info");
		} finally {
			if (held.ok) await held.lock.release();
		}
	});

	it("shows the standby state in the status report", async () => {
		const held = await acquireLock({ path: heldLock(), pid: process.pid });
		expect(held.ok).toBe(true);
		try {
			const { pi, ctx } = await start(roboClawConfig());
			await pi.run("status", ctx);
			expect(ctx.lastNotification).toContain("- transports: robo_claw (standby");
		} finally {
			if (held.ok) await held.lock.release();
		}
	});
});

describe("adapter — pairing survives a restart", () => {
	function stateWith(sessionId: string): string {
		return JSON.stringify({
			version: 1,
			sessions: {
				[sessionId]: {
					updatedAt: 1,
					trusted: { "discord:42": 1 },
					pending: {},
					paused: [],
					conversations: [{ transport: "discord", conversationId: "chan-1" }],
				},
			},
		});
	}

	it("loads pairing state written by a previous run of the same session", async () => {
		await writeFile(stateFile, stateWith("session-same"), "utf8");
		const { pi, ctx } = await start(undefined, { sessionId: "session-same" });
		await pi.run("status", ctx);
		expect(ctx.lastNotification).toContain("- paired chats: 1");
		expect(ctx.lastNotification).toContain("- conversations: 1");
	});

	it("does not inherit pairing state from a different session", async () => {
		await writeFile(stateFile, stateWith("other-session"), "utf8");
		const { pi, ctx } = await start(undefined, { sessionId: "session-same" });
		await pi.run("status", ctx);
		expect(ctx.lastNotification).toContain("- paired chats: 0");
	});

	it("flushes state to disk on shutdown", async () => {
		const { pi, ctx } = await start();
		await pi.emit("session_shutdown", { reason: "reload" }, ctx);
		expect(await exists(stateFile)).toBe(true);
	});
});

describe("adapter — digest sources", () => {
	it("includes the branch and changed files from git", async () => {
		const { pi, ctx } = await start();
		pi.execResults.set("rev-parse", { stdout: "feat/core\n", code: 0 });
		pi.execResults.set("numstat", { stdout: "10\t2\tsrc/a.ts\n3\t1\tsrc/b.ts\n", code: 0 });

		await pi.run("digest", ctx);

		expect(ctx.lastNotification).toContain("branch `feat/core`");
		expect(ctx.lastNotification).toContain("**Changes (2 files, +13/-3)**");
		expect(ctx.lastNotification).toContain("`src/a.ts` +10/-2");
	});

	it("runs git against the session directory, not the process directory", async () => {
		const { pi, ctx } = await start();
		await pi.run("digest", ctx);
		expect(pi.execCalls[0]).toEqual(["git", "-C", dir, "rev-parse", "--abbrev-ref", "HEAD"]);
	});

	it("omits git data when git fails", async () => {
		const { pi, ctx } = await start();
		await pi.run("digest", ctx);
		expect(ctx.lastNotification).not.toContain("branch `");
		expect(ctx.lastNotification).not.toContain("**Changes");
	});

	it("includes the last shell test run", async () => {
		const { pi, ctx } = await start();
		await pi.emit("tool_execution_start", { toolCallId: "t1", toolName: "bash", args: { command: "npm test" } }, ctx);
		await pi.emit(
			"tool_execution_end",
			{
				toolCallId: "t1",
				toolName: "bash",
				isError: false,
				result: { content: [{ type: "text", text: "      Tests  312 passed (312)" }] },
			},
			ctx,
		);

		await pi.run("digest", ctx);
		expect(ctx.lastNotification).toContain("**Tests:** npm test — 312 passed");
	});

	it("does not report a non-test command as a test run", async () => {
		const { pi, ctx } = await start();
		await pi.emit("tool_execution_start", { toolCallId: "t1", toolName: "bash", args: { command: "ls -la" } }, ctx);
		await pi.emit("tool_execution_end", { toolCallId: "t1", toolName: "bash", isError: false, result: {} }, ctx);

		await pi.run("digest", ctx);
		expect(ctx.lastNotification).not.toContain("**Tests:**");
	});

	it("reports a failing test run", async () => {
		const { pi, ctx } = await start();
		await pi.emit("tool_execution_start", { toolCallId: "t1", toolName: "bash", args: { command: "go test ./..." } }, ctx);
		await pi.emit("tool_execution_end", { toolCallId: "t1", toolName: "bash", isError: true, result: {} }, ctx);

		await pi.run("digest", ctx);
		expect(ctx.lastNotification).toContain("go test ./... — failed");
	});

	it("shows the card locally when nothing is paired", async () => {
		const { pi, ctx } = await start();
		pi.execResults.set("rev-parse", { stdout: "main\n", code: 0 });
		await pi.run("digest", ctx);
		expect(ctx.lastNotification).toContain("No paired conversation");
		expect(ctx.lastNotification).toContain("### wiring-session — idle");
		expect(ctx.lastNotification).toContain("branch `main`");
	});
});

describe("adapter — remote tool policy (G1)", () => {
	async function startWithFake(
		bridgeConfig: Record<string, unknown>,
	): Promise<{ pi: FakePi; ctx: FakeCtx; transport: FakeTransport }> {
		const transport = new FakeTransport();
		const { pi, ctx } = await start(
			{ bridge: { requirePairing: false, ...bridgeConfig } },
			{ transports: [transport] },
		);
		return { pi, ctx, transport };
	}

	/** Simulates the user message pi emits once a bridge prompt reaches the agent. */
	async function userMessage(pi: FakePi, ctx: FakeCtx, text: string): Promise<void> {
		await pi.emit("message_start", { message: { role: "user", content: [{ type: "text", text }] } }, ctx);
	}

	it("blocks every tool on a messenger-originated turn under no-tools", async () => {
		const { pi, ctx, transport } = await startWithFake({ remoteToolPolicy: "no-tools" });
		await transport.inject({ text: "delete everything" });
		await userMessage(pi, ctx, "delete everything");

		const [result] = await pi.emit("tool_call", { toolCallId: "t1", toolName: "bash", input: {} }, ctx);

		expect(result).toMatchObject({ block: true });
	});

	it("allows a read-only tool on a remote turn under read-only", async () => {
		const { pi, ctx, transport } = await startWithFake({ remoteToolPolicy: "read-only" });
		await transport.inject({ text: "what changed?" });
		await userMessage(pi, ctx, "what changed?");

		const [result] = await pi.emit("tool_call", { toolCallId: "t1", toolName: "read", input: {} }, ctx);

		expect(result).toBeUndefined();
	});

	it("blocks a mutating tool on a remote turn under read-only", async () => {
		const { pi, ctx, transport } = await startWithFake({ remoteToolPolicy: "read-only" });
		await transport.inject({ text: "publish it" });
		await userMessage(pi, ctx, "publish it");

		const [result] = await pi.emit("tool_call", { toolCallId: "t1", toolName: "bash", input: {} }, ctx);

		expect(result).toMatchObject({ block: true });
	});

	it("leaves a locally typed turn unrestricted", async () => {
		const { pi, ctx } = await startWithFake({ remoteToolPolicy: "no-tools" });
		await userMessage(pi, ctx, "run the tests");

		const [result] = await pi.emit("tool_call", { toolCallId: "t1", toolName: "bash", input: {} }, ctx);

		expect(result).toBeUndefined();
	});

	it("does not restrict a remote turn under the default policy", async () => {
		const { pi, ctx, transport } = await startWithFake({});
		await transport.inject({ text: "go" });
		await userMessage(pi, ctx, "go");

		const [result] = await pi.emit("tool_call", { toolCallId: "t1", toolName: "bash", input: {} }, ctx);

		expect(result).toBeUndefined();
	});

	it("clears the remote flag when the turn settles", async () => {
		const { pi, ctx, transport } = await startWithFake({ remoteToolPolicy: "no-tools" });
		await transport.inject({ text: "go" });
		await userMessage(pi, ctx, "go");
		await pi.emit("agent_settled", {}, ctx);

		const [result] = await pi.emit("tool_call", { toolCallId: "t1", toolName: "bash", input: {} }, ctx);

		expect(result).toBeUndefined();
	});

	it("does not treat another extension's injected input as a remote turn", async () => {
		const { pi, ctx } = await startWithFake({ remoteToolPolicy: "no-tools" });
		await pi.emit("input", { source: "extension", text: "from another extension" }, ctx);
		await userMessage(pi, ctx, "from another extension");

		const [result] = await pi.emit("tool_call", { toolCallId: "t1", toolName: "bash", input: {} }, ctx);

		expect(result).toBeUndefined();
	});

	it("rejects a new prompt before injecting when the pending queue is full", async () => {
		const { pi, ctx, transport } = await startWithFake({ remoteToolPolicy: "no-tools" });
		for (let i = 0; i < 16; i++) {
			await transport.inject({ text: `remote ${i}` });
		}
		expect(pi.userMessages).toHaveLength(16);

		await transport.inject({ text: "overflow prompt" });

		expect(pi.userMessages).toHaveLength(16);
		expect(pi.userMessages.some((entry) => entry.text === "overflow prompt")).toBe(false);
		expect(ctx.notifications.some((entry) => entry.level === "error")).toBe(true);

		// The oldest pending prompt is still tracked as remote, not downgraded to local.
		await userMessage(pi, ctx, "remote 0");
		const [result] = await pi.emit("tool_call", { toolCallId: "t1", toolName: "bash", input: {} }, ctx);
		expect(result).toMatchObject({ block: true });
	});

	it("does not restrict the in-flight local turn for a queued bridge followUp", async () => {
		const { pi, ctx, transport } = await startWithFake({ remoteToolPolicy: "no-tools" });
		await userMessage(pi, ctx, "local work");
		ctx.idle = false;
		await transport.inject({ text: "remote follow up" });
		expect(pi.userMessages.at(-1)).toEqual({ text: "remote follow up", deliverAs: "followUp" });

		const [localResult] = await pi.emit("tool_call", { toolCallId: "t1", toolName: "bash", input: {} }, ctx);
		expect(localResult).toBeUndefined();

		ctx.idle = true;
		await userMessage(pi, ctx, "remote follow up");
		const [remoteResult] = await pi.emit("tool_call", { toolCallId: "t2", toolName: "bash", input: {} }, ctx);
		expect(remoteResult).toMatchObject({ block: true });
	});
});

describe("adapter — remote tool approval (G1)", () => {
	async function startWithFake(
		bridgeConfig: Record<string, unknown>,
	): Promise<{ pi: FakePi; ctx: FakeCtx; transport: FakeTransport }> {
		const transport = new FakeTransport();
		const { pi, ctx } = await start(
			{ bridge: { requirePairing: false, ...bridgeConfig } },
			{ transports: [transport] },
		);
		return { pi, ctx, transport };
	}

	async function remoteTurn(
		bridgeConfig: Record<string, unknown>,
	): Promise<{ pi: FakePi; ctx: FakeCtx }> {
		const { pi, ctx, transport } = await startWithFake(bridgeConfig);
		await transport.inject({ text: "go" });
		await pi.emit("message_start", { message: { role: "user", content: [{ type: "text", text: "go" }] } }, ctx);
		return { pi, ctx };
	}

	it("asks the operator before running an allowed remote tool", async () => {
		const { pi, ctx } = await remoteTurn({ remoteToolApproval: "each" });
		ctx.confirmResult = true;

		const [result] = await pi.emit("tool_call", { toolCallId: "t1", toolName: "bash", input: {} }, ctx);

		expect(result).toBeUndefined();
		expect(ctx.confirmCalls).toHaveLength(1);
		expect(ctx.confirmCalls[0]?.title).toContain("bash");
	});

	it("blocks the tool when the operator declines", async () => {
		const { pi, ctx } = await remoteTurn({ remoteToolApproval: "each" });
		ctx.confirmResult = false;

		const [result] = await pi.emit("tool_call", { toolCallId: "t1", toolName: "bash", input: {} }, ctx);

		expect(result).toMatchObject({ block: true });
	});

	it("does not ask the operator for a local turn", async () => {
		const { pi, ctx } = await startWithFake({ remoteToolApproval: "each" });
		await pi.emit("message_start", { message: { role: "user", content: [{ type: "text", text: "go" }] } }, ctx);

		await pi.emit("tool_call", { toolCallId: "t1", toolName: "bash", input: {} }, ctx);

		expect(ctx.confirmCalls).toHaveLength(0);
	});

	it("blocks without asking when the policy already forbids the tool", async () => {
		const { pi, ctx } = await remoteTurn({ remoteToolPolicy: "no-tools", remoteToolApproval: "each" });

		const [result] = await pi.emit("tool_call", { toolCallId: "t1", toolName: "bash", input: {} }, ctx);

		expect(result).toMatchObject({ block: true });
		expect(ctx.confirmCalls).toHaveLength(0);
	});
});

describe("adapter — digest TODO source", () => {
	it("includes the latest assistant checklist in the digest", async () => {
		const { pi, ctx } = await start();
		await pi.emit(
			"message_end",
			{
				message: {
					role: "assistant",
					content: [{ type: "text", text: "Progress:\n- [x] write tests\n- [ ] ship it" }],
				},
			},
			ctx,
		);

		await pi.run("digest", ctx);

		expect(ctx.lastNotification).toContain("Pending (1/2)");
		expect(ctx.lastNotification).toContain("ship it");
	});
});

describe("adapter — installed version", () => {
	it("reports the installed version from the package manifest", async () => {
		const { pi, ctx } = await start();
		await pi.run("version", ctx);
		expect(ctx.lastNotification).toMatch(/pi-bot-connect \d+\.\d+\.\d+/);
		expect(ctx.lastNotification).toContain(`node ${process.version}`);
	});

	it("accepts --version and -v as aliases", async () => {
		const { pi, ctx } = await start();
		await pi.run("--version", ctx);
		expect(ctx.lastNotification).toMatch(/pi-bot-connect \d+\.\d+\.\d+/);
		await pi.run("-v", ctx);
		expect(ctx.lastNotification).toMatch(/pi-bot-connect \d+\.\d+\.\d+/);
	});

	it("includes the extension version in status", async () => {
		const { pi, ctx } = await start();
		await pi.run("status", ctx);
		expect(ctx.lastNotification).toMatch(/- extension: pi-bot-connect \d+\.\d+\.\d+/);
	});

	it("includes the extension version in doctor", async () => {
		const { pi, ctx } = await start();
		await pi.run("doctor", ctx);
		expect(ctx.lastNotification).toMatch(/- extension: pi-bot-connect \d+\.\d+\.\d+/);
	});
});
