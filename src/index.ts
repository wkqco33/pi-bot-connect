/**
 * pi extension entry point.
 *
 * This is the only file that knows about pi. It is a thin shell:
 *
 *   pi events  ──► Bridge (transport-agnostic core)  ──► Transports
 *   pi API     ◄── BridgeHost                          ◄── Envelope
 *
 * Everything testable lives in `src/core/` and `src/bridge.ts`. Keep this file
 * free of decisions — if you are about to add an `if` that encodes policy,
 * that policy belongs in the core with a test.
 */

import { randomInt } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR_NAME, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Bridge, MemoryBridgeStore, type BridgeHost, type BridgeStore } from "./bridge.js";
import { parseConfigFile } from "./config.js";
import { formatDuration } from "./core/commands.js";
import { buildWorkDigest } from "./core/digest.js";
import type { DigestFileChange } from "./core/digest.js";
import type { DigestTodo } from "./core/digest.js";
import { createRuntimeLogger } from "./core/logger.js";
import { extractAssistantText, extractToolText, summarize } from "./core/message.js";
import { formatChallengeCode } from "./core/pairing.js";
import { formatDoctorReport, formatStatusLabel, formatStatusReport, type TransportStatusEntry } from "./core/status.js";
import { summarizeStartupNotes } from "./core/operator-notices.js";
import { boundFailureMessage } from "./core/start-failure.js";
import { formatVersionReport, parsePackageMeta, VERSION_UNAVAILABLE_NOTICE, type PackageMeta } from "./core/version.js";
import { toolEndLabel, toolStartLabel } from "./core/progress.js";
import { extractMarkdownTodos } from "./core/todo.js";
import {
	decideRemoteToolAccess,
	remoteToolApprovalPrompt,
	remoteToolBlockReason,
	remoteToolDeclinedReason,
	type RemoteToolPolicy,
} from "./core/tool-policy.js";
import { resolveConfig, type BridgeConfig, type PromptImage } from "./core/types.js";
import { parseGitBranch, parseGitNumstat, summarizeTestRun } from "./core/work.js";
import { FileBridgeStore } from "./file-store.js";
import { createTransports, listTransportFactories, type CreatedTransports, type CreateTransportsOptions } from "./transports/index.js";

const COMMAND_KEY = "bot-connect";
/** Pending remote prompts must be bounded without dropping tracked prompts. */
const MAX_PENDING_BRIDGE_PROMPTS = 16;
const DEBUG = process.env.PI_BOT_CONNECT_DEBUG === "1" || process.env.PI_BOT_CONNECT_DEBUG === "true";

const logger = createRuntimeLogger(COMMAND_KEY, { write: (line) => process.stderr.write(line) }, DEBUG);

// ---------------------------------------------------------------------------
// Config loading
// ---------------------------------------------------------------------------

interface LoadedConfig {
	readonly config: BridgeConfig;
	readonly transports: Readonly<Record<string, unknown>>;
	readonly notes: readonly string[];
}

type JsonReadResult =
	| { readonly ok: true; readonly value: unknown }
	| { readonly ok: false; readonly error: string };

async function readJsonFile(path: string): Promise<JsonReadResult | undefined> {
	let raw: string;
	try {
		raw = await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		return { ok: false, error: `cannot read ${path}: ${String(error)}` };
	}
	try {
		return { ok: true, value: JSON.parse(raw) as unknown };
	} catch (error) {
		return { ok: false, error: `invalid JSON in ${path}: ${String(error)}` };
	}
}

function configPaths(cwd: string): { global: string; project: string } {
	return {
		global: join(homedir(), CONFIG_DIR_NAME, "agent", `${COMMAND_KEY}.json`),
		project: join(cwd, CONFIG_DIR_NAME, `${COMMAND_KEY}.json`),
	};
}

/**
 * `PI_BOT_CONNECT_CONFIG` replaces config discovery entirely. It exists so tests
 * and CI can run without depending on a developer's real global config.
 */
function configSources(cwd: string): ReadonlyArray<readonly [string, string]> {
	const override = process.env.PI_BOT_CONNECT_CONFIG;
	if (override !== undefined && override.length > 0) {
		return [["override", override]];
	}
	const paths = configPaths(cwd);
	return [
		["global", paths.global],
		["project", paths.project],
	];
}

/** Global config first, project config second (project wins). */
async function loadBridgeConfig(cwd: string): Promise<LoadedConfig> {
	const notes: string[] = [];
	let merged: Partial<BridgeConfig> = {};
	let transports: Record<string, unknown> = {};

	for (const [scope, path] of configSources(cwd)) {
		const raw = await readJsonFile(path);
		if (raw === undefined) continue;
		if (!raw.ok) {
			notes.push(`${scope} config: ${raw.error}`);
			continue;
		}
		const parsed = parseConfigFile(raw.value);
		for (const error of parsed.errors) notes.push(`${scope} config: ${error}`);
		for (const warning of parsed.warnings) notes.push(`${scope} config: ${warning}`);
		merged = { ...merged, ...parsed.config };
		transports = { ...transports, ...parsed.transports };
	}

	return { config: resolveConfig(merged), transports, notes };
}

/**
 * Installed extension directory. pi exposes no version getter, so the manifest
 * next to `src/` is the source of truth. It resolves inside the installed
 * package because the published tarball keeps `src/` and `package.json` together.
 */
function packagePath(): string {
	return fileURLToPath(new URL("../package.json", import.meta.url));
}

async function loadPackageMeta(): Promise<PackageMeta | null> {
	const raw = await readJsonFile(packagePath());
	if (raw === undefined || !raw.ok) return null;
	return parsePackageMeta(raw.value);
}

/**
 * Durable state file path. `PI_BOT_CONNECT_STATE` overrides it (used by tests);
 * the value is resolved once so the state file and its lock directory always
 * live in the same resolved directory, even for a bare filename.
 */
function statePath(): string {
	const override = process.env.PI_BOT_CONNECT_STATE;
	if (override !== undefined && override.length > 0) return resolve(override);
	return join(homedir(), CONFIG_DIR_NAME, "agent", `${COMMAND_KEY}-state.json`);
}

/** Lock files live next to the resolved state file; one per bot credential. */
function lockDir(): string {
	return join(dirname(statePath()), "locks");
}

/**
 * Stable across `pi --continue` and `/reload`, new for `/new`. That is exactly
 * the key we want for scoping trust and broadcast targets.
 */
function sessionKey(ctx: ExtensionContext): string {
	try {
		const id = ctx.sessionManager.getSessionId();
		if (typeof id === "string" && id.length > 0) return id;
	} catch (error) {
		logger.debug("session id unavailable, falling back to the session file", { error: String(error) });
	}
	try {
		const file = ctx.sessionManager.getSessionFile();
		if (typeof file === "string" && file.length > 0) return file;
	} catch (error) {
		logger.debug("session file unavailable, using an ephemeral key", { error: String(error) });
	}
	return "ephemeral";
}

/**
 * Builds the content pi expects. A text-only prompt stays a plain string so that
 * skill and template expansion keep working for remote commands.
 *
 * pi's `ImageContent` is flat (`{ type, data, mimeType }`); the compiler's
 * `ExtensionAPI` types are authoritative for this shape.
 */
function buildPromptContent(
	text: string,
	images: readonly PromptImage[] | undefined,
): string | Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> {
	if (images === undefined || images.length === 0) return text;
	return [
		{ type: "text", text },
		...images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mediaType })),
	];
}

/** The last shell command the agent ran, used for the digest's test line. */
interface LastShellRun {
	readonly command: string;
	readonly failed: boolean;
	readonly output: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export interface BotConnectDeps {
	/** Injected in wiring tests so the bridge can be driven without a network. */
	readonly createTransports?: (options: CreateTransportsOptions) => CreatedTransports;
}

export default async function botConnect(pi: ExtensionAPI, deps: BotConnectDeps = {}): Promise<void> {
	const createTransportSet = deps.createTransports ?? createTransports;
	const loadTime = await loadBridgeConfig(process.cwd());
	const localCommand = loadTime.config.localCommand;
	const extensionMeta = await loadPackageMeta();

	let bridge: Bridge | null = null;
	let store: FileBridgeStore | null = null;
	let currentSessionKey = "ephemeral";
	let startupNotes: string[] = [];
	let sessionCtx: ExtensionContext | null = null;
	let runningTool: string | undefined;
	/**
	 * Prompts handed to pi by this bridge that have not shown up as a user
	 * message yet. Tool policy is scoped to these prompts, never to any other
	 * extension's injected input.
	 */
	const pendingBridgePrompts: string[] = [];
	/** Monotonic turn id; `remoteTurnId` is the turn a bridge prompt started. */
	let turnId = 0;
	let remoteTurnId: number | null = null;
	let lastAssistantText = "";
	let lastUserPrompt = "";
	/** Latest assistant checklist, kept across turns for the digest's TODO section. */
	let lastTodos: DigestTodo[] = [];
	let lastShell: LastShellRun | null = null;
	/** Keyed by tool call id so parallel bash calls cannot overwrite each other. */
	const shellCommands = new Map<string, string>();

	const host: BridgeHost = {
		sendPrompt(text, options) {
			if (pendingBridgePrompts.length >= MAX_PENDING_BRIDGE_PROMPTS) {
				logger.error("remote prompt rejected: pending bridge prompt queue is full", {
					pending: pendingBridgePrompts.length,
				});
				sessionCtx?.ui.notify(`[${COMMAND_KEY}] failed to inject prompt: too many pending remote prompts`, "error");
				return;
			}
			const content = buildPromptContent(text, options?.images);
			// Tag the prompt before pi can emit its user message so the tool policy
			// can tell a bridge turn from another extension's prompt.
			pendingBridgePrompts.push(text);
			const dropPending = () => {
				const index = pendingBridgePrompts.indexOf(text);
				if (index !== -1) pendingBridgePrompts.splice(index, 1);
			};
			try {
				if (options?.deliverAs) {
					pi.sendUserMessage(content, { deliverAs: options.deliverAs });
					return;
				}
				// Race guard: the agent may have become busy since routing.
				if (sessionCtx && !sessionCtx.isIdle()) {
					pi.sendUserMessage(content, { deliverAs: "followUp" });
					return;
				}
				pi.sendUserMessage(content);
			} catch (error) {
				dropPending();
				logger.error("failed to inject remote prompt", { error: String(error) });
				sessionCtx?.ui.notify(`[${COMMAND_KEY}] failed to inject prompt: ${boundFailureMessage(String(error))}`, "error");
			}
		},
		abort() {
			sessionCtx?.abort();
		},
		isIdle() {
			return sessionCtx ? sessionCtx.isIdle() : true;
		},
		notify(text, level) {
			sessionCtx?.ui.notify(`[${COMMAND_KEY}] ${text}`, level ?? "info");
		},
		// A standby transport can become the live one long after startup, so the
		// footer has to follow the state instead of freezing the first snapshot.
		onTransportStateChange() {
			sessionCtx?.ui.setStatus(COMMAND_KEY, statusLabel());
		},
		// The host can hand base64 image content to the model. Whether a specific
		// transport can produce the bytes is decided per message by the bridge.
		acceptsAttachments: true,
		get cwd() {
			return sessionCtx?.cwd ?? process.cwd();
		},
		get sessionName() {
			return pi.getSessionName();
		},
		now: () => Date.now(),
		// CSPRNG digits: pairing codes guard remote control in shared channels.
		random: () => randomInt(0, 10) / 10,
		logger,
	};

	function publishInBackground(delivery: Promise<number> | undefined): void {
		void delivery?.catch((error: unknown) => {
			logger.warn("background publish failed", { error: String(error) });
		});
	}

	/** Transport state in the shape `core/status.ts` renders. */
	function transportStatusEntries(): TransportStatusEntry[] {
		if (!bridge) return [];
		return bridge.diagnostics().map((entry) => ({
			id: entry.id,
			status: entry.status,
			...(entry.detail === undefined ? {} : { detail: entry.detail }),
		}));
	}

	function statusLabel(): string {
		if (!bridge) return `${COMMAND_KEY}: off`;
		return formatStatusLabel({ label: COMMAND_KEY, transports: transportStatusEntries() });
	}

	function versionLine(): string {
		return extensionMeta === null
			? "- extension: version unknown"
			: `- extension: ${extensionMeta.name} ${extensionMeta.version}`;
	}

	function renderVersion(): string {
		if (extensionMeta === null) return VERSION_UNAVAILABLE_NOTICE;
		return formatVersionReport({
			name: extensionMeta.name,
			version: extensionMeta.version,
			node: process.version,
			location: dirname(packagePath()),
		});
	}

	function renderStatus(): string {
		if (!bridge) return `${COMMAND_KEY}: no active session.`;
		const snapshot = bridge.snapshot();
		return formatStatusReport({
			label: COMMAND_KEY,
			extensionLine: versionLine(),
			transports: transportStatusEntries(),
			availableTransports: listTransportFactories().map((factory) => factory.id),
			trusted: snapshot.trusted.length,
			conversations: snapshot.conversations,
			paused: snapshot.paused,
			pending: snapshot.pending.length,
			localCommand,
		});
	}

	function renderDoctor(): { text: string; healthy: boolean } {
		if (!bridge) return { text: `${COMMAND_KEY}: no active session.`, healthy: false };
		const snapshot = bridge.snapshot();
		return formatDoctorReport({
			label: COMMAND_KEY,
			extensionLine: versionLine(),
			transports: transportStatusEntries(),
			sessionKey: currentSessionKey,
			stateFile: statePath(),
			persistent: store !== null,
			stateWriteFailed: store?.writeFailed === true,
			trusted: snapshot.trusted.length,
			conversations: snapshot.conversations,
			pending: snapshot.pending.length,
			startupNotes,
		});
	}

	async function buildDigest(ctx: ExtensionContext): Promise<string> {
		const active = bridge;
		const work = await collectWorkContext(ctx.cwd);
		const testSummary = lastShell === null ? undefined : summarizeTestRun(lastShell);

		return buildWorkDigest(
			{
				cwd: ctx.cwd,
				agentState: ctx.isIdle() ? "idle" : "busy",
				sessionName: pi.getSessionName(),
				runningTool,
				lastUserPrompt: lastUserPrompt.length > 0 ? lastUserPrompt : undefined,
				lastAssistantSummary: lastAssistantText.length > 0 ? summarize(lastAssistantText, 300) : undefined,
				...(lastTodos.length > 0 ? { todos: lastTodos } : {}),
				...work,
				testSummary,
			},
			{ maxLength: active?.config.digest.maxLength },
		);
	}

	/**
	 * Gathers git state for the digest. Every failure is soft: a project that is
	 * not a git repository simply produces a digest without branch information.
	 */
	async function collectWorkContext(
		cwd: string,
	): Promise<{ branch?: string; changes?: DigestFileChange[] }> {
		const branchOutput = await runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
		const numstatOutput = await runGit(cwd, ["diff", "--numstat", "HEAD"]);

		const branch = branchOutput === null ? undefined : parseGitBranch(branchOutput);
		const changes = numstatOutput === null ? undefined : parseGitNumstat(numstatOutput, { max: 50 });

		return {
			...(branch === undefined ? {} : { branch }),
			...(changes === undefined ? {} : { changes }),
		};
	}

	async function runGit(cwd: string, args: readonly string[]): Promise<string | null> {
		try {
			// `-C` rather than a cwd option: the session cwd is not necessarily the
			// process cwd.
			const result = await pi.exec("git", ["-C", cwd, ...args], { timeout: 5_000 });
			return result.code === 0 ? result.stdout : null;
		} catch (error) {
			logger.debug("git command failed", { args: args.join(" "), error: String(error) });
			return null;
		}
	}

	async function handleLocalCommand(args: string, ctx: ExtensionContext): Promise<void> {
		const sub = args.trim().split(/\s+/)[0] ?? "";
		const active = bridge;

		if (sub === "" || sub === "help") {
			ctx.ui.notify(renderStatus(), "info");
			return;
		}

		if (sub === "status") {
			ctx.ui.notify(renderStatus(), "info");
			return;
		}

		if (sub === "version" || sub === "--version" || sub === "-v") {
			ctx.ui.notify(renderVersion(), extensionMeta === null ? "warning" : "info");
			return;
		}

		if (sub === "doctor") {
			const report = renderDoctor();
			ctx.ui.notify(report.text, report.healthy ? "info" : "warning");
			return;
		}

		if (!active) {
			ctx.ui.notify(`${COMMAND_KEY}: no active session.`, "warning");
			return;
		}

		if (sub === "pair") {
			const snapshot = active.snapshot();
			if (snapshot.pending.length === 0) {
				ctx.ui.notify("No pending pairing. Have the remote user send any message; the code appears here.", "info");
				return;
			}
			const now = Date.now();
			const lines = snapshot.pending.map(
				(entry) =>
					`- ${entry.key}: ${formatChallengeCode(entry.code)} (expires in ${formatDuration(entry.expiresAt - now)})`,
			);
			ctx.ui.notify(`Pending pairing codes:\n${lines.join("\n")}`, "info");
			return;
		}

		if (sub === "digest") {
			const digest = await buildDigest(ctx);
			const delivered = await active.publish("digest", digest);
			if (delivered > 0) {
				ctx.ui.notify(`Digest sent to ${delivered} conversation(s).`, "info");
				return;
			}
			// Nothing is paired yet, so show the card locally instead of dropping it.
			ctx.ui.notify(`No paired conversation to send a digest to. Preview:\n\n${digest}`, "warning");
			return;
		}

		if (sub === "pause" || sub === "resume") {
			const paused = sub === "pause";
			const count = active.setAllPaused(paused);
			ctx.ui.notify(`${paused ? "Paused" : "Resumed"} ${count} conversation(s).`, "info");
			return;
		}

		if (sub === "disconnect") {
			const count = active.disconnectAll();
			ctx.ui.notify(`Revoked ${count} pairing(s).`, "info");
			return;
		}

		if (sub === "config") {
			ctx.ui.notify(`${COMMAND_KEY} config:\n${JSON.stringify(active.config, null, 2)}`, "info");
			return;
		}

		ctx.ui.notify(`Unknown subcommand '${sub}'. Try /${localCommand} help.`, "warning");
	}

	// --- local command surface ------------------------------------------------

	pi.registerCommand(localCommand, {
		description:
			"Local control for the messenger bridge (status, doctor, version, pair, digest, pause, resume, disconnect)",
		handler: async (args, ctx) => {
			await handleLocalCommand(args, ctx);
		},
	});

	// --- lifecycle ------------------------------------------------------------

	pi.on("session_start", async (_event, ctx) => {
		sessionCtx = ctx;
		const loaded = await loadBridgeConfig(ctx.cwd);
		const created = createTransportSet({
			transportConfig: loaded.transports,
			lockDir: lockDir(),
			logger,
		});

		currentSessionKey = sessionKey(ctx);
		remoteTurnId = null;
		turnId = 0;
		pendingBridgePrompts.length = 0;
		lastTodos = [];
		const notes = [...loaded.notes, ...created.errors];
		let bridgeStore: BridgeStore;
		try {
			store = await FileBridgeStore.open({
				path: statePath(), sessionId: currentSessionKey, logger,
				onPersistenceChange(healthy) {
					if (!healthy) sessionCtx?.ui.notify(`[${COMMAND_KEY}] state could not be saved; run /connect doctor.`, "error");
				},
			});
			bridgeStore = store;
		} catch (error) {
			store = null;
			bridgeStore = new MemoryBridgeStore();
			logger.error("failed to open persistent store", { error: String(error) });
			notes.push(`could not open ${statePath()}: ${String(error)}. Pairing will not survive a restart.`);
		}

		bridge = new Bridge({ host, config: loaded.config, store: bridgeStore });
		for (const transport of created.transports) {
			await bridge.register(transport);
		}

		ctx.ui.setStatus(COMMAND_KEY, statusLabel());

		startupNotes = notes.map(boundFailureMessage);
		if (startupNotes.length > 0) ctx.ui.notify(summarizeStartupNotes(startupNotes), "warning");
	});

	pi.on("session_shutdown", async () => {
		await bridge?.stop();
		bridge = null;
		// Persist before the session runtime goes away, so a reload or restart
		// does not force the user to pair again.
		if (store) {
			await store.flush();
			store = null;
		}
		sessionCtx = null;
		runningTool = undefined;
		remoteTurnId = null;
		turnId = 0;
		pendingBridgePrompts.length = 0;
		lastAssistantText = "";
		lastUserPrompt = "";
		lastTodos = [];
		startupNotes = [];
	});

	// --- session tracking for digest + progress -------------------------------

	pi.on("before_agent_start", async (event, ctx) => {
		sessionCtx = ctx;
		lastUserPrompt = event.prompt;
	});

	// A turn injected by the bridge is untrusted input. The policy only ever
	// applies to a user message that matches a prompt this bridge handed to pi;
	// another extension's input and local typing stay unrestricted.
	pi.on("message_start", async (event, ctx) => {
		sessionCtx = ctx;
		if (event.message.role !== "user") return;
		turnId += 1;
		const text = extractAssistantText(event.message.content);
		const index = pendingBridgePrompts.indexOf(text);
		if (index === -1) {
			remoteTurnId = null;
			return;
		}
		pendingBridgePrompts.splice(index, 1);
		remoteTurnId = turnId;
	});

	pi.on("agent_start", async (_event, ctx) => {
		sessionCtx = ctx;
		lastAssistantText = "";
		// A new turn gets a new progress card instead of editing the last one, and
		// the card says what is happening while the model reasons (no tool events).
		const activeBridge = bridge;
		activeBridge?.beginTurn();
		publishInBackground(activeBridge?.publishTurnStart());
	});

	pi.on("tool_execution_start", async (event, ctx) => {
		sessionCtx = ctx;
		runningTool = event.toolName;
		if (event.toolName === "bash" && isRecord(event.args) && typeof event.args.command === "string") {
			shellCommands.set(event.toolCallId, event.args.command);
		}
		// Only the tool *name* is ever sent: arguments routinely carry paths, tokens
		// and file contents. The bridge throttles and edits one card per turn.
		publishInBackground(bridge?.publishProgress(toolStartLabel(event.toolName)));
	});

	pi.on("tool_execution_end", async (event, ctx) => {
		sessionCtx = ctx;
		runningTool = undefined;

		if (event.toolName === "bash") {
			const command = shellCommands.get(event.toolCallId);
			shellCommands.delete(event.toolCallId);
			if (command !== undefined) {
				lastShell = { command, failed: event.isError === true, output: extractToolText(event.result) };
			}
		}

		publishInBackground(bridge?.publishProgress(toolEndLabel(event.toolName, event.isError !== true)));
	});

	pi.on("message_end", async (event, ctx) => {
		sessionCtx = ctx;
		if (event.message.role !== "assistant") return;
		const text = extractAssistantText(event.message.content);
		if (text.length > 0) lastAssistantText = text;
		const todos = extractMarkdownTodos(text);
		if (todos.length > 0) lastTodos = todos;
	});

	// Blocks a tool call on a messenger-originated turn per the configured policy,
	// and optionally asks the local operator to approve it. The decisions are pure
	// (`core/tool-policy.ts`); this handler only adapts them to pi.
	pi.on("tool_call", async (event, ctx) => {
		if (remoteTurnId !== turnId) return undefined;
		const policy: RemoteToolPolicy = bridge?.config.remoteToolPolicy ?? "unrestricted";
		if (decideRemoteToolAccess(policy, event.toolName) === "block") {
			logger.warn("blocked a tool on a remote turn", { tool: event.toolName, policy });
			return { block: true, reason: remoteToolBlockReason(policy, event.toolName) };
		}
		if ((bridge?.config.remoteToolApproval ?? "off") !== "each") return undefined;

		const prompt = remoteToolApprovalPrompt(event.toolName);
		let approved = false;
		try {
			approved = await ctx.ui.confirm(prompt.title, prompt.message);
		} catch (error) {
			logger.warn("tool approval prompt failed", { error: String(error) });
		}
		if (approved) return undefined;
		logger.warn("operator declined a remote tool", { tool: event.toolName });
		return { block: true, reason: remoteToolDeclinedReason(event.toolName) };
	});

	pi.on("agent_settled", async (_event, ctx) => {
		sessionCtx = ctx;
		runningTool = undefined;
		remoteTurnId = null;
		pendingBridgePrompts.length = 0;
		ctx.ui.setStatus(COMMAND_KEY, statusLabel());
		const text = lastAssistantText;
		lastAssistantText = "";
		const activeBridge = bridge;
		if (!activeBridge || text.length === 0) return;
		// The bridge redacts, renders and splits to the transport's limit, so the
		// full answer goes out instead of a summary truncated to fit one message.
		publishInBackground(activeBridge.publish("reply", text));
	});
}
