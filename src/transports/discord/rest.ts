/**
 * Thin Discord REST client.
 *
 * Only the four calls the bridge needs. `fetch` and the retry delay are
 * injected, so rate-limit and error handling are testable without a network.
 */

import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DISCORD_API_VERSION } from "./normalize.js";

export const DISCORD_API_BASE = `https://discord.com/api/v${DISCORD_API_VERSION}`;

/** Per-request deadline. Discord normally answers well within this. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

/** Backoff for transient 5xx/network failures, in milliseconds. */
const RETRY_BASE_MS = 250;
const RETRY_MAX_MS = 5_000;

export interface DiscordBotIdentity {
	readonly id: string;
	readonly username: string;
}

/**
 * The REST surface the transport depends on. Declared structurally so tests can
 * substitute a fake without casting.
 */
export interface DiscordApi {
	getBotIdentity(): Promise<DiscordBotIdentity>;
	resolveGatewayUrl(): Promise<string>;
	createMessage(channelId: string, content: string, signal?: AbortSignal): Promise<{ id: string }>;
	editMessage(channelId: string, messageId: string, content: string, signal?: AbortSignal): Promise<void>;
	triggerTyping(channelId: string, signal?: AbortSignal): Promise<void>;
}

export interface DiscordRestOptions {
	readonly token: string;
	readonly apiBase?: string;
	readonly fetchImpl?: typeof fetch;
	readonly delayImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
	readonly maxRateLimitRetries?: number;
	/** Aborts an individual HTTP request so a hung socket cannot block a turn. */
	readonly timeoutMs?: number;
}

interface RequestInitLike {
	readonly method: string;
	readonly body?: string;
}

interface DiscordBotManifest {
	readonly version?: unknown;
	readonly repository?: unknown;
}

function repositoryUrl(manifest: DiscordBotManifest): string {
	const repository = manifest.repository;
	const raw = typeof repository === "object" && repository !== null
		? (repository as Record<string, unknown>).url
		: undefined;
	if (typeof raw !== "string" || raw.length === 0) return "https://github.com/wkqco33/pi-bot-connect";
	return raw.replace(/^git\+/, "").replace(/\.git$/, "");
}

/** Discord expects `DiscordBot (<repo url>, <version>)`; read both from the manifest. */
function loadUserAgent(): string {
	try {
		const path = fileURLToPath(new URL("../../../package.json", import.meta.url));
		const manifest = JSON.parse(readFileSync(path, "utf8")) as DiscordBotManifest;
		const version = typeof manifest.version === "string" && manifest.version.length > 0 ? manifest.version : "0.0.0";
		return `DiscordBot (${repositoryUrl(manifest)}, ${version})`;
	} catch {
		return "DiscordBot (https://github.com/wkqco33/pi-bot-connect, 0.0.0)";
	}
}

const DISCORD_USER_AGENT = loadUserAgent();

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class DiscordRest implements DiscordApi {
	private readonly token: string;
	private readonly apiBase: string;
	private readonly fetchImpl: typeof fetch;
	private readonly delayImpl: NonNullable<DiscordRestOptions["delayImpl"]>;
	private readonly maxRetries: number;
	private readonly timeoutMs: number;

	constructor(options: DiscordRestOptions) {
		this.token = options.token;
		this.apiBase = options.apiBase ?? DISCORD_API_BASE;
		this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
		this.delayImpl = options.delayImpl ?? ((ms, signal) => delay(ms, undefined, { signal }));
		this.maxRetries = options.maxRateLimitRetries ?? 1;
		this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
	}

	async getBotIdentity(): Promise<DiscordBotIdentity> {
		const body = await this.request("/users/@me", { method: "GET" });
		if (!isRecord(body) || typeof body.id !== "string") {
			throw new Error("Discord /users/@me did not return a bot id");
		}
		return { id: body.id, username: typeof body.username === "string" ? body.username : body.id };
	}

	async resolveGatewayUrl(): Promise<string> {
		const body = await this.request("/gateway/bot", { method: "GET" });
		if (!isRecord(body) || typeof body.url !== "string") {
			throw new Error("Discord /gateway/bot did not return a gateway url");
		}
		return body.url;
	}

	async createMessage(channelId: string, content: string, signal?: AbortSignal): Promise<{ id: string }> {
		const body = await this.request(`/channels/${encodeURIComponent(channelId)}/messages`, {
			method: "POST",
			body: JSON.stringify({ content }),
		}, signal);
		if (!isRecord(body) || typeof body.id !== "string") {
			throw new Error("Discord did not return a message id");
		}
		return { id: body.id };
	}

	async editMessage(channelId: string, messageId: string, content: string, signal?: AbortSignal): Promise<void> {
		await this.request(
			`/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`,
			{ method: "PATCH", body: JSON.stringify({ content }) },
			signal,
		);
	}

	/** Shows the "bot is typing" indicator, which Discord clears after ~10 seconds. */
	async triggerTyping(channelId: string, signal?: AbortSignal): Promise<void> {
		await this.request(`/channels/${encodeURIComponent(channelId)}/typing`, { method: "POST" }, signal);
	}

	// --- internals -----------------------------------------------------------

	private async send(path: string, init: RequestInitLike, signal: AbortSignal): Promise<Response> {
		try {
			return await this.fetchImpl(`${this.apiBase}${path}`, {
				method: init.method,
				headers: {
					Authorization: `Bot ${this.token}`,
					"Content-Type": "application/json",
					// Discord rejects requests without a recognisable user agent.
					"User-Agent": DISCORD_USER_AGENT,
				},
				signal,
				...(init.body === undefined ? {} : { body: init.body }),
			});
		} catch (error) {
			throw new Error(`Discord ${init.method} ${path} could not be sent: ${String(error)}`, { cause: error });
		}
	}

	private retryDelayMs(attempt: number): number {
		return Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_MAX_MS);
	}

	private async request(path: string, init: RequestInitLike, signal?: AbortSignal): Promise<unknown> {
		let lastError: Error | null = null;

		for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
			signal?.throwIfAborted();
			const deadline = AbortSignal.timeout(this.timeoutMs);
			const requestSignal = signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
			let response: Response;
			try {
				response = await this.send(path, init, requestSignal);
			} catch (error) {
				signal?.throwIfAborted();
				// Network-level failures are as transient as a 5xx; retry them too.
				lastError = error instanceof Error ? error : new Error(String(error));
				if (attempt < this.maxRetries) {
					await this.delayImpl(this.retryDelayMs(attempt), signal);
					continue;
				}
				throw lastError;
			}

			if (response.status === 429) {
				lastError = new Error(`Discord ${init.method} ${path} was rate limited`);
				if (attempt < this.maxRetries) {
					await this.delayImpl(await this.readRetryAfter(response), signal);
					continue;
				}
				throw lastError;
			}

			if (response.status >= 500) {
				lastError = new Error(await this.describeError(response, init.method, path));
				if (attempt < this.maxRetries) {
					await this.delayImpl(this.retryDelayMs(attempt), signal);
					continue;
				}
				throw lastError;
			}

			if (!response.ok) {
				throw new Error(await this.describeError(response, init.method, path));
			}

			const body = await this.readJson(response, init.method, path);
			signal?.throwIfAborted();
			return body;
		}

		throw lastError ?? new Error(`Discord ${init.method} ${path} failed`);
	}

	private async readJson(response: Response, method: string, path: string): Promise<unknown> {
		if (response.status === 204) return undefined;
		const body = await response.text().catch(() => "");
		if (body.length === 0) return undefined;
		try {
			return JSON.parse(body) as unknown;
		} catch (error) {
			throw new Error(`Discord returned a non-JSON body for ${method} ${path}: ${String(error)}`);
		}
	}

	private async readRetryAfter(response: Response): Promise<number> {
		const header = response.headers.get("retry-after");
		const fromHeader = header === null ? Number.NaN : Number(header);
		if (Number.isFinite(fromHeader) && fromHeader >= 0) return Math.min(fromHeader * 1000, 10_000);

		const body = await response.json().catch(() => null);
		const fromBody = isRecord(body) && typeof body.retry_after === "number" ? body.retry_after : Number.NaN;
		if (Number.isFinite(fromBody) && fromBody >= 0) return Math.min(fromBody * 1000, 10_000);
		return 1000;
	}

	private async describeError(response: Response, method: string, path: string): Promise<string> {
		const body = await response.json().catch(() => null);
		const detail = isRecord(body) && typeof body.message === "string" ? ` (${body.message})` : "";

		let hint = "";
		if (response.status === 401) hint = " The bot token is missing, expired or malformed.";
		else if (response.status === 403) hint = " The bot lacks a permission or scope for this action.";
		else if (response.status === 404) hint = " The channel does not exist, or the bot cannot see it.";

		return `Discord ${method} ${path} failed with status ${response.status}${detail}.${hint}`;
	}
}
