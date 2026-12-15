/**
 * The bridge: binds transports to the routing core and to a pi session.
 *
 * It owns no platform code. Everything platform-specific lives behind the
 * `Transport` contract; everything session-specific lives behind `BridgeHost`.
 * That is what makes the whole thing testable with `FakeTransport`.
 */

import { executeRemoteCommand, type RemoteCommandContext } from "./core/commands.js";
import { capChunkCount, chunkForTransport } from "./core/chunk.js";
import { chunkMarkdown } from "./core/markdown-blocks.js";
import { renderMarkdown } from "./core/markdown.js";
import {
	ATTACHMENTS_UNSUPPORTED_NOTICE,
	ATTACHMENT_FETCH_FAILED_NOTICE,
	ATTACHMENT_NOT_AN_IMAGE_NOTICE,
	ATTACHMENT_TOO_LARGE_NOTICE,
	ATTACHMENT_TOO_MANY_NOTICE,
	PAUSED_NOTICE,
	RATE_LIMITED_NOTICE,
	truncatedNotice,
	unknownCommandNotice,
} from "./core/notices.js";
import { isFreshChallenge, pairingCodeNotice, pairingPrompt, pairingSuccessPrompt, type PendingChallenge } from "./core/pairing.js";
import { thinkingLabel } from "./core/progress.js";
import { OperatorNotices } from "./core/operator-notices.js";
import { OutboundQueue } from "./outbound-queue.js";
import { takeToken, type RateLimitBucket, type RateLimitPolicy } from "./core/rate-limit.js";
import { redactWithReport } from "./core/redact.js";
import { route, type UnsupportedFeature } from "./core/router.js";
import {
	classifyStartFailure,
	standbyDetail,
	startFailureNotice,
	type LockHolder,
} from "./core/start-failure.js";
import {
	identityKey,
	resolveConfig,
	type AttachmentPolicy,
	type BridgeConfig,
	type Envelope,
	type FetchedAttachment,
	type Logger,
	type OutboundKind,
	type PromptImage,
	type PromptOptions,
	type SendReceipt,
	type Transport,
	type TransportDiagnostics,
	type TransportId,
} from "./core/types.js";

export interface ConversationTarget {
	readonly transport: TransportId;
	readonly conversationId: string;
	readonly threadId?: string;
}

/**
 * Canonical destination key. Pause state, outbound ordering and snapshots all
 * use this key, so pausing a Telegram topic (`threadId` present) does not pause
 * its sibling topics, while a plain conversation keeps the readable
 * `transport:conversationId` form.
 */
export function targetKey(target: ConversationTarget): string {
	const base = `${target.transport}:${target.conversationId}`;
	return target.threadId === undefined || target.threadId.length === 0 ? base : `${base}#${target.threadId}`;
}

export interface SendRequest extends ConversationTarget {
	readonly kind: OutboundKind;
	readonly text: string;
	/** Update an existing message instead of posting a new one. */
	readonly editKey?: string;
}

export interface BridgeSnapshot {
	readonly transports: readonly TransportId[];
	readonly trusted: readonly string[];
	readonly paused: readonly string[];
	readonly pending: ReadonlyArray<{ readonly key: string; readonly code: string; readonly expiresAt: number }>;
	readonly conversations: number;
}

export interface BridgeStore {
	isTrusted(identity: string): boolean;
	trust(identity: string, at: number): void;
	revoke(identity: string): void;
	pairedAt(identity: string): number | undefined;
	listTrusted(): readonly string[];

	getPending(key: string): PendingChallenge | undefined;
	setPending(key: string, pending: PendingChallenge | undefined): void;
	listPending(): ReadonlyArray<{ readonly key: string; readonly pending: PendingChallenge }>;

	isPaused(key: string): boolean;
	setPaused(key: string, paused: boolean): void;

	rememberConversation(target: ConversationTarget): void;
	forgetConversation(target: ConversationTarget): void;
	listConversations(): readonly ConversationTarget[];
}

export class MemoryBridgeStore implements BridgeStore {
	private readonly trusted = new Map<string, number>();
	private readonly pending = new Map<string, PendingChallenge>();
	private readonly paused = new Set<string>();
	private readonly conversations = new Map<string, ConversationTarget>();

	isTrusted(identity: string): boolean {
		return this.trusted.has(identity);
	}

	trust(identity: string, at: number): void {
		this.trusted.set(identity, at);
	}

	revoke(identity: string): void {
		this.trusted.delete(identity);
	}

	pairedAt(identity: string): number | undefined {
		return this.trusted.get(identity);
	}

	listTrusted(): readonly string[] {
		return [...this.trusted.keys()];
	}

	getPending(key: string): PendingChallenge | undefined {
		return this.pending.get(key);
	}

	setPending(key: string, pending: PendingChallenge | undefined): void {
		if (pending === undefined) this.pending.delete(key);
		else this.pending.set(key, pending);
	}

	listPending(): ReadonlyArray<{ readonly key: string; readonly pending: PendingChallenge }> {
		return [...this.pending.entries()].map(([key, pending]) => ({ key, pending }));
	}

	isPaused(key: string): boolean {
		return this.paused.has(key);
	}

	setPaused(key: string, paused: boolean): void {
		if (paused) this.paused.add(key);
		else this.paused.delete(key);
	}

	rememberConversation(target: ConversationTarget): void {
		this.conversations.set(targetKey(target), target);
	}

	forgetConversation(target: ConversationTarget): void {
		this.conversations.delete(targetKey(target));
	}

	listConversations(): readonly ConversationTarget[] {
		return [...this.conversations.values()];
	}
}

/** Everything the bridge needs from the pi session, without importing pi. */
export interface BridgeHost {
	sendPrompt(text: string, options?: PromptOptions): void;
	abort(): void;
	isIdle(): boolean;
	notify(text: string, level?: "info" | "warning" | "error"): void;
	/** Called when a transport changes state after startup (standby -> running). */
	onTransportStateChange?(transportId: TransportId): void;
	/** False until the host can forward attachment bytes to the model. */
	readonly acceptsAttachments: boolean;
	readonly cwd: string;
	readonly sessionName?: string;
	now(): number;
	random(): number;
	readonly logger: Logger;
}

/** Renders a router `unsupported` action for the user. */
const UNSUPPORTED_NOTICES: Record<UnsupportedFeature, string> = {
	attachments: ATTACHMENTS_UNSUPPORTED_NOTICE,
	"attachment-not-image": ATTACHMENT_NOT_AN_IMAGE_NOTICE,
	"attachment-too-large": ATTACHMENT_TOO_LARGE_NOTICE,
	"attachment-too-many": ATTACHMENT_TOO_MANY_NOTICE,
};

/** Injected timer, so tests decide when a takeover attempt happens. */
export type StandbyTimer = (run: () => void, delayMs: number) => () => void;

/** A second terminal waits this long before trying the credential again. */
export const DEFAULT_STANDBY_RETRY_MS = 15_000;

/**
 * Pairing is unauthenticated input: a stranger in a shared channel can guess
 * codes. Throttle it in its own bucket so a pairing flood neither amplifies
 * terminal notices nor exhausts the prompt/command budgets.
 */
const PAIRING_RATE_LIMIT: RateLimitPolicy = { capacity: 10, refillPerMs: 10 / 60_000 };

/**
 * `setTimeout` with an `unref`ed handle: a pending takeover attempt must never
 * be the reason a pi process stays alive.
 */
function systemStandbyTimer(run: () => void, delayMs: number): () => void {
	const timer = setTimeout(run, delayMs);
	if (typeof timer === "object" && timer !== null && "unref" in timer) timer.unref();
	return () => clearTimeout(timer);
}

export interface BridgeOptions {
	readonly host: BridgeHost;
	readonly config?: Partial<BridgeConfig>;
	readonly store?: BridgeStore;
	/** Takeover retry cadence for standby transports. */
	readonly standbyRetryMs?: number;
	/** Injected in tests. Defaults to an unref'ed `setTimeout`. */
	readonly standbyTimer?: StandbyTimer;
}

export class Bridge {
	readonly config: BridgeConfig;
	readonly store: BridgeStore;

	private readonly host: BridgeHost;
	private readonly transports = new Map<TransportId, Transport>();
	private readonly startErrors = new Map<TransportId, string>();
	private readonly healthErrors = new Set<TransportId>();
	private readonly operatorNotices = new OperatorNotices();
	/**
	 * Transports whose credential another pi process legitimately holds. Not an
	 * error: this session takes the bot over when that process lets go.
	 */
	private readonly standby = new Map<TransportId, LockHolder | null>();
	private readonly standbyRetryMs: number;
	private readonly standbyTimer: StandbyTimer;
	private cancelStandbyRetry: (() => void) | null = null;
	private stopped = false;
	private readonly outbound = new OutboundQueue();
	private progress = { turn: 0, keys: new Map<string, string>(), lastAt: Number.NEGATIVE_INFINITY };
	/** Per-identity token buckets for remote input. */
	private readonly rateBuckets = new Map<string, RateLimitBucket>();
	/** Last time a rate-limit notice was sent, keyed by identity:transport. */
	private readonly rateNoticeAt = new Map<string, number>();
	/** Last fresh pairing code shown locally per destination, to avoid repeats. */
	private readonly pairNoticeCodes = new Map<string, string>();

	constructor(options: BridgeOptions) {
		this.host = options.host;
		this.config = resolveConfig(options.config);
		this.store = options.store ?? new MemoryBridgeStore();
		this.standbyRetryMs = options.standbyRetryMs ?? DEFAULT_STANDBY_RETRY_MS;
		this.standbyTimer = options.standbyTimer ?? systemStandbyTimer;
	}

	/** Registers and starts a transport. */
	/**
	 * Registers and starts a transport.
	 *
	 * A transport that fails to start is recorded, not thrown: a bad token must
	 * not tear down the session or block other transports. `/connect doctor`
	 * surfaces the reason.
	 */
	async register(transport: Transport): Promise<void> {
		if (this.transports.has(transport.id)) {
			throw new Error(`Transport '${transport.id}' is already registered`);
		}
		this.transports.set(transport.id, transport);
		this.stopped = false;
		await this.startTransport(transport);
		this.scheduleStandbyRetry();
	}

	/**
	 * Starts one transport, recording (never throwing) how it ended.
	 *
	 * `quiet` is used by the takeover retry: a credential that is still owned
	 * elsewhere must not re-notify on every attempt.
	 */
	private async startTransport(transport: Transport, options: { quiet?: boolean } = {}): Promise<boolean> {
		try {
			await transport.start((envelope) => this.onEnvelope(envelope), (status) => this.onTransportHealth(transport.id, status));
			this.startErrors.delete(transport.id);
			this.standby.delete(transport.id);
			this.host.logger.info("transport started", { transport: transport.id });
			return true;
		} catch (error) {
			const failure = classifyStartFailure(error);
			if (failure.kind === "standby") {
				// The bot is not broken, it is simply owned elsewhere. Say that in one
				// short line instead of an error wall, and wait for the lock.
				this.standby.set(transport.id, failure.holder);
				this.startErrors.delete(transport.id);
				if (options.quiet === true) {
					this.host.logger.debug("still standing by", { transport: transport.id });
					return false;
				}
				this.host.logger.warn("transport standing by: another process owns this credential", {
					transport: transport.id,
					holderPid: failure.holder?.pid,
				});
				return false;
			}

			this.standby.delete(transport.id);
			this.startErrors.set(transport.id, failure.detail);
			this.host.logger.error("transport failed to start", { transport: transport.id, error: failure.detail });
			this.host.notify(startFailureNotice(transport.id, failure.detail), "error");
			return false;
		}
	}

	/**
	 * Tries the standby credentials again. Called on a timer and exposed so the
	 * wiring test does not have to wait for wall-clock time.
	 */
	async retryStandby(): Promise<void> {
		if (this.stopped) return;
		this.cancelStandbyRetry?.();
		this.cancelStandbyRetry = null;

		for (const id of [...this.standby.keys()]) {
			const transport = this.transports.get(id);
			if (transport === undefined) {
				this.standby.delete(id);
				continue;
			}
			const started = await this.startTransport(transport, { quiet: true });
			if (this.stopped) {
				// Shutdown happened while `start()` was in flight.
				await this.stopTransport(transport);
				return;
			}
			// Either the credential is ours now or starting it failed for another
			// reason; both mean the footer must stop saying standby.
			if (started || this.startErrors.has(id)) this.host.onTransportStateChange?.(id);
		}

		this.scheduleStandbyRetry();
	}

	private onTransportHealth(id: TransportId, status: "running" | "error"): void {
		if (this.stopped || !this.transports.has(id)) return;
		if (status === "running") {
			if (!this.healthErrors.delete(id)) return;
			this.operatorNotices.recover(id, "connection");
		} else {
			this.healthErrors.add(id);
			if (this.operatorNotices.fail(id, "connection")) {
				this.host.notify(`${id}: connection unavailable; run /connect doctor.`, "warning");
			}
		}
		this.host.onTransportStateChange?.(id);
	}

	private noticeDeliveryFailure(id: TransportId): void {
		if (this.stopped || !this.operatorNotices.fail(id, "delivery")) return;
		this.host.notify(`${id}: message delivery failed; run /connect doctor.`, "warning");
		this.host.onTransportStateChange?.(id);
	}

	private scheduleStandbyRetry(): void {
		this.cancelStandbyRetry?.();
		this.cancelStandbyRetry = null;
		if (this.stopped || this.standby.size === 0) return;
		this.cancelStandbyRetry = this.standbyTimer(() => {
			this.cancelStandbyRetry = null;
			void this.retryStandby();
		}, this.standbyRetryMs);
	}

	async stop(): Promise<void> {
		this.stopped = true;
		this.outbound.cancelAll();
		this.cancelStandbyRetry?.();
		this.cancelStandbyRetry = null;
		for (const transport of this.transports.values()) {
			await this.stopTransport(transport);
		}
		this.transports.clear();
		this.healthErrors.clear();
		this.operatorNotices.clear();
	}

	/**
	 * A takeover can be in flight when the session shuts down. Stopping again
	 * after it lands is what keeps a freshly earned lock off the disk.
	 */
	private async stopTransport(transport: Transport): Promise<void> {
		try {
			await transport.stop();
		} catch (error) {
			this.host.logger.warn("transport failed to stop", {
				transport: transport.id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/** Health view for `/connect doctor`. Never contains secrets. */
	diagnostics(): readonly TransportDiagnostics[] {
		return [...this.transports.values()].map((transport) => {
			if (this.standby.has(transport.id)) {
				const holder = this.standby.get(transport.id) ?? null;
				return { id: transport.id, status: "standby", detail: standbyDetail(holder, this.standbyRetryMs) };
			}
			const error = this.startErrors.get(transport.id);
			const healthError = this.healthErrors.has(transport.id);
			const sendError = this.operatorNotices.failed(transport.id, "delivery");
			const detail = error ?? (healthError ? "connection unavailable" : transport.diagnose?.());
			const fullDetail = sendError ? `${detail === undefined ? "" : `${detail}; `}message delivery failed` : detail;
			return {
				id: transport.id,
				status: error !== undefined || healthError || sendError ? "error" : "running",
				...(fullDetail === undefined ? {} : { detail: fullDetail }),
			};
		});
	}

	get transportIds(): readonly TransportId[] {
		return [...this.transports.keys()];
	}

	/** Transports that actually receive messages in this process. */
	get runningTransportIds(): readonly TransportId[] {
		return [...this.transports.keys()].filter((id) => !this.standby.has(id) && !this.startErrors.has(id));
	}

	async onEnvelope(envelope: Envelope): Promise<void> {
		const identity = identityKey(envelope.transport, envelope.userId);
		const key = targetKey(this.targetFor(envelope));
		const authenticated = this.isAuthenticated(identity);

		const actions = route({
			envelope,
			config: this.config,
			authenticated,
			pendingChallenge: this.store.getPending(key),
			busy: !this.host.isIdle(),
			attachmentPolicy: this.attachmentPolicy(envelope.transport),
			now: this.host.now(),
			random: () => this.host.random(),
		});

		for (const action of actions) {
			await this.applyAction(action, envelope, identity, key);
		}
	}

	/**
	 * Attachment acceptance is a *pair* of capabilities: the host must be able to
	 * give the model image content, and this transport must be able to produce the
	 * bytes. Either one missing means the message is refused, not guessed at.
	 */
	private attachmentPolicy(transportId: TransportId): AttachmentPolicy {
		const transport = this.transports.get(transportId);
		return {
			accepts: this.host.acceptsAttachments && transport?.fetchAttachment !== undefined,
			allowedMediaTypes: this.config.attachments.allowedMediaTypes,
			maxCount: this.config.attachments.maxCount,
			maxBytes: this.config.attachments.maxBytes,
		};
	}

	private isAuthenticated(identity: string): boolean {
		if (this.config.allowUsers.includes(identity)) return true;
		if (!this.config.requirePairing) return true;
		return this.store.isTrusted(identity);
	}

	/** Pure token-bucket check; `null` policy means the limit is disabled. */
	private rateLimitPolicy(kind: "prompt" | "command"): RateLimitPolicy | null {
		const perMinute = kind === "prompt" ? this.config.rateLimit.promptsPerMinute : this.config.rateLimit.commandsPerMinute;
		if (!Number.isFinite(perMinute) || perMinute <= 0) return null;
		return { capacity: perMinute, refillPerMs: perMinute / 60_000 };
	}

	private allowRequest(kind: "prompt" | "command", identity: string): boolean {
		const policy = this.rateLimitPolicy(kind);
		if (policy === null) return true;
		const key = `${kind}:${identity}`;
		const decision = takeToken(this.rateBuckets.get(key), this.host.now(), policy);
		this.rateBuckets.set(key, decision.bucket);
		if (!decision.allowed) this.host.logger.warn("remote input rate limited", { kind, identity });
		return decision.allowed;
	}

	private allowPairing(identity: string): boolean {
		const key = `pairing:${identity}`;
		const decision = takeToken(this.rateBuckets.get(key), this.host.now(), PAIRING_RATE_LIMIT);
		this.rateBuckets.set(key, decision.bucket);
		if (!decision.allowed) this.host.logger.warn("pairing attempt rate limited", { identity });
		return decision.allowed;
	}

	/** Tells the user once per minute; repeated notices would amplify the flood. */
	private async replyRateLimited(envelope: Envelope, identity: string): Promise<void> {
		const key = `${envelope.transport}:${identity}`;
		const now = this.host.now();
		const last = this.rateNoticeAt.get(key);
		if (last !== undefined && now - last < 60_000) return;
		this.rateNoticeAt.set(key, now);
		await this.reply(envelope, RATE_LIMITED_NOTICE);
	}

	private async applyAction(
		action: ReturnType<typeof route>[number],
		envelope: Envelope,
		identity: string,
		key: string,
	): Promise<void> {
		if (action.type === "ignore") {
			this.host.logger.debug("ignored message", { reason: action.reason, transport: envelope.transport });
			return;
		}

		if (action.type === "pair") {
			this.store.trust(identity, this.host.now());
			this.store.setPending(key, undefined);
			this.pairNoticeCodes.delete(key);
			this.remember(envelope);
			this.host.logger.info("paired remote identity", { transport: envelope.transport, identity });
			this.host.notify(`Paired ${identity}`, "info");
			await this.reply(envelope, pairingSuccessPrompt(identity, this.config.localCommand));
			return;
		}

		if (action.type === "pair-required") {
			// Throttle before touching the pending challenge or notifying the
			// operator: a flood must not rotate the displayed code or spam the TUI.
			if (!this.allowPairing(identity)) {
				await this.replyRateLimited(envelope, identity);
				return;
			}
			this.store.setPending(key, action.pending);
			// The code belongs in the terminal, never in the chat that must prove itself.
			if (isFreshChallenge(action.reason) && this.pairNoticeCodes.get(key) !== action.pending.code) {
				this.pairNoticeCodes.set(key, action.pending.code);
				this.host.notify(pairingCodeNotice(action.pending, { ttlMs: this.config.pairingTtlMs }), "info");
			}
			await this.reply(
				envelope,
				pairingPrompt(action.pending, action.reason, {
					digits: action.pending.code.length,
					maxAttempts: this.config.pairingMaxAttempts,
					commandName: this.config.localCommand,
				}),
			);
			return;
		}

		this.remember(envelope);

		if (action.type === "unsupported") {
			await this.reply(envelope, UNSUPPORTED_NOTICES[action.feature]);
			return;
		}

		if (action.type === "command") {
			if (!this.allowRequest("command", identity)) {
				await this.replyRateLimited(envelope, identity);
				return;
			}
			await this.runCommand(action.name, action.args, envelope, identity, key);
			return;
		}

		if (this.store.isPaused(key)) {
			await this.reply(envelope, PAUSED_NOTICE);
			return;
		}

		if (!this.allowRequest("prompt", identity)) {
			await this.replyRateLimited(envelope, identity);
			return;
		}

		await this.forwardPrompt(action, envelope);
	}

	/** Downloads any attachments, then hands the prompt to the session. */
	private async forwardPrompt(
		action: Extract<ReturnType<typeof route>[number], { type: "prompt" }>,
		envelope: Envelope,
	): Promise<void> {
		const attachments = action.attachments ?? [];
		let images: PromptImage[] | undefined;

		if (attachments.length > 0) {
			const transport = this.transports.get(envelope.transport);
			const fetchAttachment = transport?.fetchAttachment?.bind(transport);
			if (fetchAttachment === undefined) {
				await this.reply(envelope, UNSUPPORTED_NOTICES.attachments);
				return;
			}

			const fetched: PromptImage[] = [];
			for (const attachment of attachments) {
				let result: FetchedAttachment;
				try {
					result = await fetchAttachment(attachment);
				} catch (error) {
					this.host.logger.warn("attachment download failed", { error: String(error) });
					await this.reply(envelope, ATTACHMENT_FETCH_FAILED_NOTICE);
					return;
				}
				// The declared media type is a hint; the transport reports what was
				// actually served. Re-check the real type before the model sees it.
				if (!this.config.attachments.allowedMediaTypes.includes(result.mediaType)) {
					this.host.logger.warn("attachment rejected after download", { mediaType: result.mediaType });
					await this.reply(envelope, ATTACHMENT_NOT_AN_IMAGE_NOTICE);
					return;
				}
				// Base64 is 4/3 of the byte length. Re-checked here because the size the
				// messenger declared is a hint, not a guarantee.
				if (Math.ceil((result.data.length * 3) / 4) > this.config.attachments.maxBytes) {
					await this.reply(envelope, ATTACHMENT_TOO_LARGE_NOTICE);
					return;
				}
				fetched.push({ mediaType: result.mediaType, data: result.data });
			}
			if (fetched.length > 0) images = fetched;
		}

		const options: PromptOptions = {
			...(action.deliverAs === undefined ? {} : { deliverAs: action.deliverAs }),
			...(images === undefined ? {} : { images }),
		};
		this.host.sendPrompt(action.text, Object.keys(options).length > 0 ? options : undefined);
		await this.notifyTyping({
			transport: envelope.transport,
			conversationId: envelope.conversationId,
			...(envelope.threadId === undefined ? {} : { threadId: envelope.threadId }),
		});
		this.host.logger.info("prompt forwarded", {
			transport: envelope.transport,
			deliverAs: action.deliverAs ?? "immediate",
			images: images?.length ?? 0,
		});
	}

	private async runCommand(
		name: string,
		args: string,
		envelope: Envelope,
		identity: string,
		key: string,
	): Promise<void> {
		const context: RemoteCommandContext = {
			transport: envelope.transport,
			identity,
			conversationId: envelope.conversationId,
			config: this.config,
			sessionName: this.host.sessionName,
			cwd: this.host.cwd,
			busy: !this.host.isIdle(),
			paused: this.store.isPaused(key),
			now: this.host.now(),
			pairedAt: this.store.pairedAt(identity),
		};

		const result = executeRemoteCommand(name, args, context);
		if (!result) {
			await this.reply(envelope, unknownCommandNotice(name));
			return;
		}
		// Audit by name and identity only: command arguments are never logged.
		this.host.logger.info("remote command", {
			transport: envelope.transport,
			identity,
			command: name,
		});

		const effect = result.effect;
		if (effect?.type === "pause") this.store.setPaused(key, true);
		if (effect?.type === "resume") this.store.setPaused(key, false);
		if (effect?.type === "abort") this.host.abort();
		if (effect?.type === "disconnect") {
			this.store.revoke(identity);
			this.disconnectConversation(envelope);
			this.store.setPending(key, undefined);
			this.pairNoticeCodes.delete(key);
			this.host.logger.info("revoked remote pairing", { transport: envelope.transport, identity });
		}

		await this.reply(envelope, result.text);
	}

	disconnectAll(): number {
		const trusted = this.store.listTrusted();
		for (const identity of trusted) this.store.revoke(identity);
		for (const target of this.store.listConversations()) this.disconnectConversation(target);
		for (const { key } of this.store.listPending()) this.store.setPending(key, undefined);
		this.pairNoticeCodes.clear();
		return trusted.length;
	}

	/** Pauses or resumes every known conversation target; returns how many. */
	setAllPaused(paused: boolean): number {
		const targets = this.store.listConversations();
		for (const target of targets) this.store.setPaused(targetKey(target), paused);
		return targets.length;
	}

	private disconnectConversation(target: ConversationTarget): void {
		const key = targetKey(target);
		this.outbound.cancel(key);
		this.progress.keys.delete(key);
		this.store.forgetConversation(target);
		this.transports.get(target.transport)?.cancelPendingConversation?.(target.conversationId, target.threadId);
	}

	private remember(envelope: Envelope): void {
		this.store.rememberConversation(this.targetFor(envelope));
	}

	private targetFor(envelope: Envelope): ConversationTarget {
		return {
			transport: envelope.transport,
			conversationId: envelope.conversationId,
			...(envelope.threadId === undefined ? {} : { threadId: envelope.threadId }),
		};
	}

	private async reply(envelope: Envelope, text: string): Promise<void> {
		await this.send({
			...this.targetFor(envelope),
			kind: "reply",
			text,
		});
	}

	/** Sends text to one conversation, rendering and chunking for that transport. */
	async send(request: SendRequest, isCurrent: () => boolean = () => true, signal?: AbortSignal): Promise<SendReceipt | null> {
		try {
			const receipt = await this.deliver(request, isCurrent, signal);
			if (receipt !== null && this.operatorNotices.failed(request.transport, "delivery")) {
				this.operatorNotices.recover(request.transport, "delivery");
				this.host.onTransportStateChange?.(request.transport);
			}
			return receipt;
		} catch (error) {
			// Outbound failure is isolated here: one rejected message (rate limit after
			// retries, 5xx, deleted channel) must not abort the turn or the broadcast.
			if (!isCurrent()) return null;
			this.host.logger.warn("outbound send failed", {
				transport: request.transport,
				kind: request.kind,
				error: error instanceof Error ? error.message : String(error),
			});
			this.noticeDeliveryFailure(request.transport);
			return null;
		}
	}

	/** The throwing primitive. Callers that need the rejection use this. */
	private async deliver(request: SendRequest, isCurrent: () => boolean, signal?: AbortSignal): Promise<SendReceipt | null> {
		const transport = this.transports.get(request.transport);
		if (!transport) {
			this.host.logger.warn("cannot send: transport not registered", { transport: request.transport });
			this.noticeDeliveryFailure(request.transport);
			return null;
		}

		const capabilities = transport.capabilities;
		// Structure-aware split first: it has to see the CommonMark source, because
		// transports that rewrite headings (`<b>`, `*`) would hide them. The
		// limit-safe chunker then stays the hard guarantee for whatever rendering
		// does to the size (html escaping grows, mrkdwn links shrink).
		const redaction = redactWithReport(request.text);
		if (redaction.hits.length > 0) {
			// Rule names only: logging the match would defeat the redaction.
			this.host.logger.info("redacted outbound text", {
				transport: request.transport,
				kind: request.kind,
				rules: redaction.hits.join(","),
			});
		}
		const budget = capChunkCount(
			chunkMarkdown(redaction.text, {
				maxLength: capabilities.maxMessageLength,
				unit: capabilities.lengthUnit,
			}).flatMap((piece) => chunkForTransport(renderMarkdown(piece, capabilities.markdown), capabilities)),
			this.config.maxChunks,
		);
		let first: SendReceipt | null = null;

		for (const [index, chunk] of budget.chunks.entries()) {
			if (!isCurrent()) return null;
			const receipt = await transport.send({
				conversationId: request.conversationId,
				kind: request.kind,
				text: chunk,
				// Only the first chunk carries the edit handle; editing a continuation
				// would leave the earlier chunks stale.
				...(index === 0 && request.editKey !== undefined ? { editKey: request.editKey } : {}),
				...(request.threadId === undefined ? {} : { threadId: request.threadId }),
			}, signal);
			if (first === null) first = receipt;
		}

		if (budget.dropped > 0 && isCurrent()) {
			// Posted as its own message, without the edit handle: editing it would
			// replace the first chunk and leave the delivered tail stale.
			await transport.send({
				conversationId: request.conversationId,
				kind: request.kind,
				text: truncatedNotice(budget.dropped),
				...(request.threadId === undefined ? {} : { threadId: request.threadId }),
			}, signal);
		}

		return isCurrent() ? first : null;
	}

	/**
	 * Starts a new turn. The next progress update posts a fresh message instead of
	 * editing the previous turn's card, and the throttle is reset so the first
	 * update of a turn always lands.
	 */
	beginTurn(): void {
		this.progress = { turn: this.progress.turn + 1, keys: new Map(), lastAt: Number.NEGATIVE_INFINITY };
	}

	/**
	 * Posts the first card of a turn ("thinking…").
	 *
	 * It deliberately does not consume the throttle budget: the first tool event
	 * of the turn must still land, and on an editable transport both update the
	 * same card.
	 */
	async publishTurnStart(): Promise<number> {
		if (!this.config.broadcast.progress) return 0;
		return this.publishProgressToConversations(thinkingLabel());
	}

	/**
	 * Publishes a coalesced progress update, throttled and edited in place on
	 * transports that support editing. Without this a long turn would post one
	 * chat message per tool call.
	 */
	async publishProgress(text: string): Promise<number> {
		if (!this.config.broadcast.progress) return 0;
		const now = this.host.now();
		if (now - this.progress.lastAt < this.config.progressMinIntervalMs) return 0;
		this.progress.lastAt = now;
		return this.publishProgressToConversations(text);
	}

	private async publishProgressToConversations(text: string): Promise<number> {
		const { turn, keys } = this.progress;
		return this.enqueueBroadcast("progress", async (target, transport, isCurrent, signal) => {
			await this.notifyTyping(target, signal);
			return isCurrent() && this.sendProgress(target, transport, text, keys, isCurrent, signal);
		}, turn);
	}

	/**
	 * Best-effort "the bot is working" hint. A transport without an indicator, or
	 * one that rejects, must never turn a progress update into a failed turn.
	 */
	private async notifyTyping(target: ConversationTarget, signal?: AbortSignal): Promise<void> {
		const transport = this.transports.get(target.transport);
		const typing = transport?.typing?.bind(transport);
		if (typing === undefined) return;
		try {
			await typing(target.conversationId, signal);
		} catch (error) {
			if (signal?.aborted) return;
			this.host.logger.debug("typing hint failed", { transport: target.transport, error: String(error) });
		}
	}

	private async sendProgress(
		target: ConversationTarget,
		transport: Transport,
		text: string,
		keys: Map<string, string>,
		isCurrent: () => boolean,
		signal: AbortSignal,
	): Promise<boolean> {
		const key = targetKey(target);
		const editKey = keys.get(key);

		if (editKey !== undefined && transport.capabilities.edit) {
			try {
				if (await this.deliver({ ...target, kind: "progress", text, editKey }, isCurrent, signal) === null) return false;
				if (this.operatorNotices.failed(target.transport, "delivery")) {
					this.operatorNotices.recover(target.transport, "delivery");
					this.host.onTransportStateChange?.(target.transport);
				}
				return true;
			} catch (error) {
				if (signal.aborted) return false;
				// The message may have been deleted, or the edit may be rate limited.
				this.host.logger.debug("progress edit failed, posting a new message", { error: String(error) });
				keys.delete(key);
			}
		}

		if (!isCurrent()) return false;
		const receipt = await this.send({ ...target, kind: "progress", text }, isCurrent, signal);
		if (receipt === null) return false;
		if (receipt.editKey !== undefined) keys.set(key, receipt.editKey);
		return true;
	}

	/** Sends a progress update to every remembered, non-paused conversation. */
	async publish(kind: OutboundKind, text: string): Promise<number> {
		// An explicit digest is a user action and is always delivered; the turn's
		// final answer is background noise a shared channel may want to suppress.
		if (kind === "reply" && !this.config.broadcast.replies) return 0;
		return this.enqueueBroadcast(kind, async (target, _transport, isCurrent, signal) =>
			(await this.send({ ...target, kind, text }, isCurrent, signal)) !== null);
	}

	private async enqueueBroadcast(
		kind: OutboundKind,
		run: (target: ConversationTarget, transport: Transport, isCurrent: () => boolean, signal: AbortSignal) => Promise<boolean>,
		turn?: number,
	): Promise<number> {
		if (this.stopped) return 0;
		const jobs: Promise<boolean>[] = [];
		for (const target of this.store.listConversations()) {
			const key = targetKey(target);
			const transport = this.transports.get(target.transport);
			if (!transport) continue;
			const available = () => !this.stopped && !this.store.isPaused(key)
				&& !this.standby.has(target.transport) && !this.startErrors.has(target.transport);
			if (!available()) continue;
			const result = this.outbound.push(key, async (signal) => {
				const isCurrent = () => !signal.aborted && available();
				return isCurrent() && run(target, transport, isCurrent, signal);
			}, turn);
			if (result) jobs.push(result);
			else if (kind !== "progress") {
				this.host.logger.warn("outbound queue full", { transport: target.transport, kind });
				this.noticeDeliveryFailure(target.transport);
			}
		}
		return (await Promise.all(jobs)).filter(Boolean).length;
	}

	/** Plain-data view of the bridge for local commands and diagnostics. */
	snapshot(): BridgeSnapshot {
		return {
			transports: this.transportIds,
			trusted: this.store.listTrusted(),
			paused: this.store
				.listConversations()
				.map((target) => targetKey(target))
				.filter((key) => this.store.isPaused(key)),
			pending: this.store.listPending().map(({ key, pending }) => ({
				key,
				code: pending.code,
				expiresAt: pending.expiresAt,
			})),
			conversations: this.store.listConversations().length,
		};
	}
}
