import { describe, expect, it } from "vitest";
import { Bridge, MemoryBridgeStore, type BridgeHost } from "./bridge.js";
import { measureLength } from "./core/chunk.js";
import { createLogger, MemoryLogSink } from "./core/logger.js";
import { ATTACHMENTS_UNSUPPORTED_NOTICE, ATTACHMENT_FETCH_FAILED_NOTICE, ATTACHMENT_NOT_AN_IMAGE_NOTICE, ATTACHMENT_TOO_LARGE_NOTICE, PAUSED_NOTICE } from "./core/notices.js";
import {
	noopLogger,
	type BridgeConfig,
	type FetchedAttachment,
	type InboundAttachment,
	type PromptImage,
	type PromptOptions,
	type SendReceipt,
	type Transport,
	type TransportCapabilities,
} from "./core/types.js";
import { FAKE_CAPABILITIES, FakeTransport } from "./transports/fake.js";

/** A transport that can resolve one small png. */
function attachmentResolver(data = "aGVsbG8="): (attachment: InboundAttachment) => Promise<FetchedAttachment> {
	return (attachment) => Promise.resolve({ mediaType: attachment.mediaType, data });
}

const PNG = { kind: "image", mediaType: "image/png", ref: "file-1" } as const;

class FakeHost implements BridgeHost {
	readonly cwd = "/work/project";
	sessionName: string | undefined = "test-session";
	logger = noopLogger;
	acceptsAttachments = false;
	readonly prompts: Array<{ text: string; deliverAs?: "steer" | "followUp"; images?: readonly PromptImage[] }> = [];
	readonly notifications: string[] = [];
	/** Level per `notifications` entry, in the same order. */
	readonly notificationLevels: string[] = [];
	aborts = 0;
	idle = true;
	clock = 1_000;
	rng: () => number = () => 0;

	sendPrompt(text: string, options?: PromptOptions): void {
		const { deliverAs, images } = options ?? {};
		this.prompts.push({
			text,
			...(deliverAs === undefined ? {} : { deliverAs }),
			...(images === undefined ? {} : { images }),
		});
	}

	abort(): void {
		this.aborts++;
	}

	isIdle(): boolean {
		return this.idle;
	}

	notify(text: string, level?: "info" | "warning" | "error"): void {
		this.notifications.push(text);
		this.notificationLevels.push(level ?? "info");
	}

	/** Transport ids whose state changed after startup. */
	readonly stateChanges: string[] = [];

	onTransportStateChange(transportId: string): void {
		this.stateChanges.push(transportId);
	}

	now(): number {
		return this.clock;
	}

	random(): number {
		return this.rng();
	}
}

/** Fails to start, like a bad token or a held lock. */
class FailingTransport implements Transport {
	readonly id = "failing";
	readonly capabilities = FAKE_CAPABILITIES;

	constructor(private readonly message: string) {}

	start(): Promise<void> {
		return Promise.reject(new Error(this.message));
	}

	stop(): Promise<void> {
		return Promise.resolve();
	}

	send(): Promise<SendReceipt> {
		return Promise.reject(new Error("not started"));
	}
}

/** Starts fine but throws while shutting down. */
class FailingStopTransport implements Transport {
	readonly id = "failing-stop";
	readonly capabilities = FAKE_CAPABILITIES;

	start(): Promise<void> {
		return Promise.resolve();
	}

	stop(): Promise<void> {
		return Promise.reject(new Error("cannot stop"));
	}

	send(): Promise<SendReceipt> {
		return Promise.resolve({ messageId: "failing-stop-1" });
	}
}

/** Contributes health detail for `/connect doctor`. */
class DiagnosingTransport extends FakeTransport {
	constructor() {
		super({ id: "diagnosing" });
	}

	diagnose(): string {
		return "connected as bot#1";
	}
}

interface Harness {
	host: FakeHost;
	bridge: Bridge;
	transport: FakeTransport;
	store: MemoryBridgeStore;
}

async function setup(
	config: Partial<BridgeConfig> = {},
	capabilities: Partial<TransportCapabilities> = {},
	options: {
		pair?: boolean;
		attachmentResolver?: (attachment: InboundAttachment) => Promise<FetchedAttachment>;
		typing?: boolean;
	} = {},
): Promise<Harness> {
	const host = new FakeHost();
	const store = new MemoryBridgeStore();
	const bridge = new Bridge({ host, config, store });
	const transport = new FakeTransport({
		capabilities,
		...(options.attachmentResolver === undefined ? {} : { attachmentResolver: options.attachmentResolver }),
		...(options.typing === undefined ? {} : { typing: options.typing }),
	});
	await bridge.register(transport);
	if (options.pair !== false) {
		// Real flow: first contact issues a challenge, the operator reads the code
		// in the terminal, then the user types it.
		await transport.inject({ text: "hello" });
		await transport.inject({ text: "000000" });
		transport.sent.length = 0;
		host.notifications.length = 0;
	}
	return { host, bridge, transport, store };
}

describe("Bridge — pairing gate", () => {
	it("challenges an unknown user and never forwards the prompt", async () => {
		const { host, transport, store } = await setup({}, {}, { pair: false });
		await transport.inject({ text: "deploy to production" });
		expect(transport.sent).toHaveLength(1);
		expect(transport.sent[0]?.text).toContain("not paired with a pi session");
		expect(host.prompts).toEqual([]);
		expect(store.isTrusted("fake:user-1")).toBe(false);
	});

	it("shows the pairing code locally and never in the chat", async () => {
		const { host, transport } = await setup({}, {}, { pair: false });
		await transport.inject({ text: "hello there" });
		const chatText = transport.allText.join("\n");
		expect(chatText).not.toContain("000000");
		expect(chatText).not.toContain("000 000");
		expect(host.notifications.join("\n")).toContain("000 000");
	});

	it("does not re-notify the operator while waiting for the code", async () => {
		const { host, transport } = await setup({}, {}, { pair: false });
		await transport.inject({ text: "hello" });
		const before = host.notifications.length;
		await transport.inject({ text: "are you there?" });
		expect(host.notifications.length).toBe(before);
	});

	it("does not show the same fresh code twice in the terminal", async () => {
		const { host, transport } = await setup({}, {}, { pair: false });
		await transport.inject({ text: "hello" });
		expect(host.notifications).toHaveLength(1);

		host.clock += 5 * 60 * 1000 + 1;
		await transport.inject({ text: "hello again" });

		// The deterministic rng produced the same code; it was already displayed.
		expect(host.notifications).toHaveLength(1);
	});

	it("rate-limits pairing attempts before the pending challenge or notice changes", async () => {
		const { host, transport, store } = await setup({}, {}, { pair: false });
		await transport.inject({ text: "hello" });
		const before = host.notifications.length;
		for (let i = 0; i < 9; i++) await transport.inject({ text: "ping" });

		await transport.inject({ text: "999999" });
		expect(transport.lastSent?.text).toContain("Too many messages");
		expect(host.notifications).toHaveLength(before);
		expect(store.getPending("fake:conv-1")?.attempts).toBe(0);
	});

	it("dedupes the pairing rate-limit reply", async () => {
		const { transport } = await setup({}, {}, { pair: false });
		await transport.inject({ text: "hello" });
		for (let i = 0; i < 9; i++) await transport.inject({ text: "ping" });

		await transport.inject({ text: "999999" });
		await transport.inject({ text: "888888" });

		expect(transport.sent.filter((message) => message.text.includes("Too many messages"))).toHaveLength(1);
	});

	it("pairs on the correct code, then forwards prompts", async () => {
		const { host, transport } = await setup({ pairingDigits: 6 }, {}, { pair: false });
		await transport.inject({ text: "hello" });
		await transport.inject({ text: "000-000" });
		expect(transport.sent.at(-1)?.text).toContain("Paired as fake:user-1");
		await transport.inject({ text: "run the tests" });
		expect(host.prompts).toEqual([{ text: "run the tests" }]);
	});

	it("does not trust a wrong code", async () => {
		const { transport, store } = await setup({}, {}, { pair: false });
		await transport.inject({ text: "hello" });
		await transport.inject({ text: "999999" });
		expect(transport.lastSent?.text).toContain("did not match");
		expect(store.isTrusted("fake:user-1")).toBe(false);
	});

	it("skips pairing for pre-trusted identities", async () => {
		const { host, transport } = await setup({ allowUsers: ["fake:user-1"] }, {}, { pair: false });
		await transport.inject({ text: "run the tests" });
		expect(host.prompts).toEqual([{ text: "run the tests" }]);
	});

	it("skips pairing entirely when requirePairing is disabled", async () => {
		const { host, transport } = await setup({ requirePairing: false }, {}, { pair: false });
		await transport.inject({ text: "run the tests" });
		expect(host.prompts).toEqual([{ text: "run the tests" }]);
	});
});

describe("Bridge — routing", () => {
	it("answers a command without invoking the model", async () => {
		const { host, transport } = await setup();
		await transport.inject({ text: "/status" });
		expect(transport.lastSent?.text).toContain("fake:user-1");
		expect(transport.lastSent?.text).toContain("- agent: idle");
		expect(host.prompts).toEqual([]);
	});

	it("uses followUp delivery while the agent is busy", async () => {
		const { host, transport } = await setup();
		host.idle = false;
		await transport.inject({ text: "one more thing" });
		expect(host.prompts).toEqual([{ text: "one more thing", deliverAs: "followUp" }]);
	});

	it("ignores unaddressed channel chatter", async () => {
		const { host, transport } = await setup({ botUsername: "piBot" });
		await transport.inject({ text: "just chatting", isDirect: false });
		expect(host.prompts).toEqual([]);
		expect(transport.sent).toEqual([]);
	});

	it("ignores unauthenticated channel chatter instead of challenging it", async () => {
		const { host, transport } = await setup({ botUsername: "piBot" }, {}, { pair: false });
		await transport.inject({ text: "just chatting", isDirect: false });
		expect(host.prompts).toEqual([]);
		expect(transport.sent).toEqual([]);
	});

	it("refuses an attachment whose real media type is not allowed", async () => {
		const { host, transport } = await setup({}, {}, {
			attachmentResolver: () => Promise.resolve({ mediaType: "text/html", data: "PGh0bWw+" }),
		});
		host.acceptsAttachments = true;
		await transport.inject({ text: "what is this?", attachments: [PNG] });

		expect(transport.lastSent?.text).toBe(ATTACHMENT_NOT_AN_IMAGE_NOTICE);
		expect(host.prompts).toEqual([]);
	});

	it("strips an addressing mention before forwarding", async () => {
		const { host, transport } = await setup({ botUsername: "piBot" });
		await transport.inject({ text: "@piBot tighten the retry loop", isDirect: false });
		expect(host.prompts).toEqual([{ text: "tighten the retry loop" }]);
	});
});

describe("Bridge — commands with effects", () => {
	it("pauses and resumes delivery", async () => {
		const { host, transport } = await setup();
		await transport.inject({ text: "/pause" });
		expect(transport.lastSent?.text).toContain("paused");

		await transport.inject({ text: "do work" });
		expect(transport.lastSent?.text).toContain("Delivery is paused");
		expect(host.prompts).toEqual([]);

		await transport.inject({ text: "/resume" });
		await transport.inject({ text: "do work" });
		expect(host.prompts).toEqual([{ text: "do work" }]);
	});

	it("keeps answering commands while paused", async () => {
		const { transport } = await setup();
		await transport.inject({ text: "/pause" });
		await transport.inject({ text: "/status" });
		expect(transport.lastSent?.text).toContain("- delivery: paused");
	});

	it("pauses a topic without pausing its sibling topic", async () => {
		const { host, transport, bridge } = await setup({}, { threads: true }, { pair: false });
		await transport.inject({ text: "hello", threadId: "1" });
		await transport.inject({ text: "000000", threadId: "1" });
		await transport.inject({ text: "/pause", threadId: "1" });

		await transport.inject({ text: "do work", threadId: "1" });
		expect(transport.lastSent?.text).toBe(PAUSED_NOTICE);
		await transport.inject({ text: "do work", threadId: "2" });
		expect(host.prompts).toEqual([{ text: "do work" }]);
		expect(bridge.snapshot().paused).toEqual(["fake:conv-1#1"]);
	});

	it("revokes the pairing on disconnect", async () => {
		const { bridge, transport, store } = await setup();
		await transport.inject({ text: "/disconnect" });
		expect(store.isTrusted("fake:user-1")).toBe(false);
		expect(await bridge.publishTurnStart()).toBe(0);
		expect(await bridge.publish("reply", "private answer")).toBe(0);
		expect(await bridge.publish("digest", "private digest")).toBe(0);
		await transport.inject({ text: "hello again" });
		expect(transport.lastSent?.text).toContain("not paired with a pi session");
	});

	it("disconnects a topic without removing another peer's topic", async () => {
		const { bridge, transport, store } = await setup({}, { threads: true }, { pair: false });
		store.trust("fake:user-1", 1);
		store.trust("fake:user-2", 1);
		await transport.inject({ text: "start", threadId: "1" });
		await transport.inject({ text: "start", threadId: "2", userId: "user-2" });
		await transport.inject({ text: "/disconnect", threadId: "1" });
		expect(await bridge.publish("reply", "answer")).toBe(1);
		expect(transport.lastSent?.threadId).toBe("2");
		expect(store.isTrusted("fake:user-2")).toBe(true);
	});

	it("requests an abort", async () => {
		const { host, transport } = await setup();
		await transport.inject({ text: "/abort" });
		expect(host.aborts).toBe(1);
	});
});

describe("Bridge — outbound shaping", () => {
	it("chunks a long reply to the transport limit", async () => {
		const { bridge, transport } = await setup({}, { maxMessageLength: 40 });
		const text = "word ".repeat(50);
		await bridge.send({ transport: "fake", conversationId: "conv-1", kind: "reply", text });
		expect(transport.sent.length).toBeGreaterThan(1);
		for (const message of transport.sent) {
			expect(message.text.length).toBeLessThanOrEqual(40);
		}
		expect(transport.sent.map((message) => message.text).join("")).toBe(text);
	});

	it("delivers every chunk when the output fits the chunk budget", async () => {
		const { bridge, transport } = await setup({ maxChunks: 5 }, { maxMessageLength: 10 });
		await bridge.send({ transport: "fake", conversationId: "conv-1", kind: "reply", text: "abcde fghij" });
		expect(transport.sent.map((message) => message.text).join("")).toBe("abcde fghij");
		expect(transport.lastSent?.text).not.toContain("truncated");
	});

	it("stops at the chunk budget and says how much was dropped", async () => {
		const { bridge, transport } = await setup({ maxChunks: 2 }, { maxMessageLength: 5 });
		await bridge.send({ transport: "fake", conversationId: "conv-1", kind: "reply", text: "abcdefghijklmno" });
		expect(transport.sent.map((message) => message.text)).toEqual([
			"abcde",
			"fghij",
			"[truncated: 1 more message(s) were not sent]",
		]);
	});

	it("never truncates a single-chunk reply when the budget is one", async () => {
		const { bridge, transport } = await setup({ maxChunks: 1 }, { maxMessageLength: 40 });
		await bridge.send({ transport: "fake", conversationId: "conv-1", kind: "reply", text: "short" });
		expect(transport.sent.map((message) => message.text)).toEqual(["short"]);
	});

	it("cuts a long reply at a heading instead of orphaning it", async () => {
		const { bridge, transport } = await setup({}, { maxMessageLength: 100 });
		const text = `## A\n\n${"a".repeat(80)}\n\n## B\n\n${"b".repeat(60)}\n`;
		await bridge.send({ transport: "fake", conversationId: "conv-1", kind: "reply", text });
		expect(transport.sent.map((message) => message.text)).toEqual([
			`## A\n\n${"a".repeat(80)}\n\n`,
			`## B\n\n${"b".repeat(60)}\n`,
		]);
	});

	it("delivers the whole reply after a semantic split", async () => {
		const { bridge, transport } = await setup({}, { maxMessageLength: 100 });
		const text = `## A\n\n${"a".repeat(80)}\n\n## B\n\n${"b".repeat(60)}\n`;
		await bridge.send({ transport: "fake", conversationId: "conv-1", kind: "reply", text });
		expect(transport.sent.map((message) => message.text).join("")).toBe(text);
	});

	it("renders a heading in every semantic chunk for the transport's flavor", async () => {
		const host = new FakeHost();
		const bridge = new Bridge({ host, config: { requirePairing: false } });
		const htmlTransport = new FakeTransport({
			id: "html",
			capabilities: { markdown: "html", maxMessageLength: 50 },
		});
		await bridge.register(htmlTransport);
		const text = `## A\n\n${"x".repeat(30)}\n\n## B\n\n${"y".repeat(30)}\n`;
		await bridge.send({ transport: "html", conversationId: "conv-1", kind: "reply", text });
		expect(htmlTransport.sent.map((message) => message.text)).toEqual([
			`<b>A</b>\n\n${"x".repeat(30)}\n\n`,
			`<b>B</b>\n\n${"y".repeat(30)}\n`,
		]);
	});

	it("keeps a rendered chunk within the limit when html escaping grows it", async () => {
		const { bridge, transport } = await setup({}, { markdown: "html", maxMessageLength: 40 });
		const text = `## A\n\n${"<".repeat(40)}\n`;
		await bridge.send({ transport: "fake", conversationId: "conv-1", kind: "reply", text });
		for (const message of transport.sent) {
			expect(message.text.length).toBeLessThanOrEqual(40);
		}
		expect(transport.sent.map((message) => message.text).join("")).toBe(`<b>A</b>\n\n${"&lt;".repeat(40)}\n`);
	});

	it("counts UTF-16 units for a transport that declared them", async () => {
		const { bridge, transport } = await setup({}, { lengthUnit: "utf16", maxMessageLength: 40 });
		const text = `## A\n\n${"😀".repeat(40)}\n`;
		await bridge.send({ transport: "fake", conversationId: "conv-1", kind: "reply", text });
		for (const message of transport.sent) {
			expect(measureLength(message.text, "utf16")).toBeLessThanOrEqual(40);
		}
		expect(transport.sent.map((message) => message.text).join("")).toBe(text);
	});

	it("renders the flavor each transport asked for", async () => {
		const host = new FakeHost();
		const bridge = new Bridge({ host, config: { requirePairing: false } });
		const htmlTransport = new FakeTransport({ id: "html", capabilities: { markdown: "html" } });
		const slackTransport = new FakeTransport({ id: "slack-ish", capabilities: { markdown: "mrkdwn" } });
		await bridge.register(htmlTransport);
		await bridge.register(slackTransport);

		await htmlTransport.inject({ text: "go" });
		await slackTransport.inject({ text: "go" });
		await bridge.publish("progress", "**bold**");

		expect(htmlTransport.lastSent?.text).toContain("<b>bold</b>");
		expect(slackTransport.lastSent?.text).toContain("*bold*");
	});

	it("redacts secrets on the way out", async () => {
		const { bridge, transport } = await setup();
		await bridge.send({
			transport: "fake",
			conversationId: "conv-1",
			kind: "reply",
			text: "token is ghp_ABCDEFGHIJKLMNOPQRSTUVWX",
		});
		expect(transport.lastSent?.text).not.toContain("ghp_ABCDEF");
		expect(transport.lastSent?.text).toContain("[redacted:github-token]");
	});

	it("records which redaction rule fired without the secret", async () => {
		const sink = new MemoryLogSink();
		const host = new FakeHost();
		host.logger = createLogger("test", sink, "debug");
		const bridge = new Bridge({ host, config: { requirePairing: false } });
		const transport = new FakeTransport();
		await bridge.register(transport);

		await bridge.send({
			transport: "fake",
			conversationId: "conv-1",
			kind: "reply",
			text: "key ghp_ABCDEFGHIJKLMNOPQRSTUVWX",
		});

		expect(sink.lines.join("\n")).toContain("github-token");
		expect(sink.lines.join("\n")).not.toContain("ABCDEF");
	});

	it("never logs prompt text", async () => {
		const sink = new MemoryLogSink();
		const host = new FakeHost();
		host.logger = createLogger("test", sink, "debug");
		const bridge = new Bridge({ host, config: { requirePairing: false } });
		const transport = new FakeTransport();
		await bridge.register(transport);

		await transport.inject({ text: "secret plan ghp_ABCDEFGHIJKLMNOPQRSTUVWX" });
		expect(sink.lines.join("")).not.toContain("ghp_ABCDEF");
		expect(sink.lines.join("")).not.toContain("secret plan");
	});

	it("sends nothing when the transport is not registered", async () => {
		const { bridge, transport } = await setup();
		await bridge.send({ transport: "nope", conversationId: "conv-1", kind: "reply", text: "hello" });
		expect(transport.sent).toEqual([]);
	});

	it("refuses an attachment the host cannot forward", async () => {
		const { host, transport } = await setup();
		await transport.inject({
			text: "what is this?",
			attachments: [{ kind: "image", mediaType: "image/png", ref: "file-1" }],
		});
		expect(transport.lastSent?.text).toBe(ATTACHMENTS_UNSUPPORTED_NOTICE);
		expect(host.prompts).toEqual([]);
	});

	it("forwards the image bytes only when both sides support it", async () => {
		// Host can hand images to the model, but this transport has no fetchAttachment.
		const withoutFetcher = await setup();
		withoutFetcher.host.acceptsAttachments = true;
		await withoutFetcher.transport.inject({ text: "what is this?", attachments: [PNG] });
		expect(withoutFetcher.host.prompts).toEqual([]);
		expect(withoutFetcher.transport.lastSent?.text).toBe(ATTACHMENTS_UNSUPPORTED_NOTICE);

		const both = await setup({}, {}, { attachmentResolver: attachmentResolver("QUJD") });
		both.host.acceptsAttachments = true;
		await both.transport.inject({ text: "what is this?", attachments: [PNG] });
		expect(both.host.prompts).toEqual([
			{ text: "what is this?", images: [{ mediaType: "image/png", data: "QUJD" }] },
		]);
	});

	it("substitutes a fallback prompt for an image-only message", async () => {
		const { host, transport } = await setup({}, {}, { attachmentResolver: attachmentResolver() });
		host.acceptsAttachments = true;
		await transport.inject({ text: "", attachments: [PNG] });
		expect(host.prompts[0]?.text).toBe("Describe the attached image.");
	});

	it("reports a failed download instead of forwarding the caption alone", async () => {
		const { host, transport } = await setup({}, {}, {
			attachmentResolver: () => Promise.reject(new Error("403 from the CDN")),
		});
		host.acceptsAttachments = true;
		await transport.inject({ text: "what is this?", attachments: [PNG] });

		expect(host.prompts).toEqual([]);
		expect(transport.lastSent?.text).toBe(ATTACHMENT_FETCH_FAILED_NOTICE);
	});

	it("rejects an image that turns out too large after download", async () => {
		// The 8 MiB cap is re-checked against the fetched bytes, not just the
		// size the messenger declared.
		const oversized = "A".repeat(Math.ceil((9 * 1024 * 1024 * 4) / 3));
		const { host, transport } = await setup({}, {}, { attachmentResolver: attachmentResolver(oversized) });
		host.acceptsAttachments = true;
		await transport.inject({ text: "look", attachments: [PNG] });

		expect(host.prompts).toEqual([]);
		expect(transport.lastSent?.text).toBe(ATTACHMENT_TOO_LARGE_NOTICE);
	});

	it("uses the shared paused notice", async () => {
		const { transport } = await setup();
		await transport.inject({ text: "/pause" });
		await transport.inject({ text: "do work" });
		expect(transport.lastSent?.text).toBe(PAUSED_NOTICE);
	});
});

describe("Bridge — broadcast policy", () => {
	it("suppresses progress cards when progress broadcast is off", async () => {
		const { bridge, host, transport } = await setup(
			{ broadcast: { progress: false, replies: true } },
			{ edit: true },
		);
		await transport.inject({ text: "start" });
		transport.sent.length = 0;

		bridge.beginTurn();
		expect(await bridge.publishTurnStart()).toBe(0);
		host.clock += 2_000;
		expect(await bridge.publishProgress("▶ bash")).toBe(0);
		expect(transport.sent).toEqual([]);
	});

	it("suppresses the final reply when reply broadcast is off", async () => {
		const { bridge, transport } = await setup({ broadcast: { progress: true, replies: false } });
		await transport.inject({ text: "start" });
		transport.sent.length = 0;

		expect(await bridge.publish("reply", "the answer")).toBe(0);
		expect(transport.sent).toEqual([]);
	});

	it("still delivers an explicit digest when reply broadcast is off", async () => {
		const { bridge, transport } = await setup({ broadcast: { progress: true, replies: false } });
		await transport.inject({ text: "start" });
		transport.sent.length = 0;

		expect(await bridge.publish("digest", "card")).toBe(1);
		expect(transport.lastSent?.text).toBe("card");
	});

	it("broadcasts by default", async () => {
		const { bridge, transport } = await setup();
		await transport.inject({ text: "start" });
		transport.sent.length = 0;
		expect(await bridge.publish("reply", "the answer")).toBe(1);
	});
});

describe("Bridge — outbound failure isolation", () => {
	it("resolves to null instead of throwing when the transport rejects the send", async () => {
		const { bridge, transport } = await setup();
		transport.failSends = true;

		await expect(
			bridge.send({ transport: "fake", conversationId: "conv-1", kind: "reply", text: "hello" }),
		).resolves.toBeNull();
	});

	it("keeps broadcasting to the other transports when one rejects", async () => {
		const host = new FakeHost();
		const bridge = new Bridge({ host, config: { requirePairing: false } });
		const failing = new FakeTransport({ id: "failing" });
		const healthy = new FakeTransport({ id: "healthy" });
		await bridge.register(failing);
		await bridge.register(healthy);
		await failing.inject({ text: "start" });
		await healthy.inject({ text: "start" });
		failing.sent.length = 0;
		healthy.sent.length = 0;
		failing.failSends = true;

		const delivered = await bridge.publish("progress", "working…");

		expect(delivered).toBe(1);
		expect(healthy.lastSent?.text).toBe("working…");
	});

	it("does not count a progress card that the transport rejected", async () => {
		const { bridge, transport } = await setup();
		await transport.inject({ text: "start" });
		transport.failSends = true;

		bridge.beginTurn();
		await expect(bridge.publishProgress("▶ bash")).resolves.toBe(0);
	});

	it("keeps routing after a reply send is rejected", async () => {
		const { host, bridge, transport } = await setup();
		transport.failSends = true;

		await bridge.onEnvelope({
			transport: "fake",
			conversationId: "conv-1",
			userId: "user-1",
			timestamp: 0,
			isDirect: true,
			text: "/status",
		});

		expect(host.prompts).toEqual([]);
	});
});

describe("Bridge — progress card", () => {
	it("gives each topic its own progress card", async () => {
		const { bridge, transport, store, host } = await setup({}, { edit: true, threads: true }, { pair: false });
		store.trust("fake:user-1", 1);
		await transport.inject({ text: "start", threadId: "1" });
		await transport.inject({ text: "start", threadId: "2" });
		bridge.beginTurn();
		await bridge.publishTurnStart();
		host.clock += 2_000;
		await bridge.publishProgress("working");
		expect(transport.sent.map((message) => message.threadId)).toEqual(["1", "2"]);
		expect(transport.edits.map((message) => [message.threadId, message.editKey]))
			.toEqual([["1", "fake-m1"], ["2", "fake-m2"]]);
	});

	it("lets a fast conversation receive replies while dropping queued work for a disconnected slow peer", async () => {
		const { bridge, transport, store } = await setup({}, {}, { pair: false });
		store.trust("fake:user-1", 1);
		store.trust("fake:user-2", 1);
		await transport.inject({ conversationId: "slow", text: "start" });
		await transport.inject({ conversationId: "fast", userId: "user-2", text: "start" });
		const send = transport.send.bind(transport);
		let unblock = () => {};
		const slow = new Promise<void>((resolve) => { unblock = resolve; });
		transport.send = async (message) => {
			if (message.conversationId === "slow" && message.text === "first") await slow;
			return send(message);
		};
		const first = bridge.publish("reply", "first");
		const queued = bridge.publish("reply", "queued");
		try {
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(transport.sent.some((message) => message.conversationId === "fast" && message.text === "first")).toBe(true);
			await transport.inject({ conversationId: "slow", text: "/disconnect" });
		} finally {
			unblock();
			await Promise.all([first, queued]);
		}
		expect(transport.sent.some((message) => message.conversationId === "slow" && message.text === "queued")).toBe(false);
	});

	it("coalesces progress behind an active send and keeps final replies in order", async () => {
		const { bridge, transport, host } = await setup({ progressMinIntervalMs: 0 }, { edit: true });
		let unblock = () => {};
		const blocked = new Promise<void>((resolve) => { unblock = resolve; });
		const send = transport.send.bind(transport);
		const attempted: string[] = [];
		transport.send = async (message) => {
			attempted.push(message.text);
			if (message.text === "thinking…") await blocked;
			return send(message);
		};
		bridge.beginTurn();
		const start = bridge.publishTurnStart();
		host.clock += 2_000;
		const earlier = bridge.publishProgress("earlier");
		host.clock += 2_000;
		const latest = bridge.publishProgress("latest");
		const reply = bridge.publish("reply", "final");
		unblock();

		expect(await Promise.all([start, earlier, latest, reply])).toEqual([1, 0, 1, 1]);
		expect(attempted).toEqual(["thinking…", "latest", "final"]);
	});

	it("cancels remaining chunks when the operator disconnects during delivery", async () => {
		const { bridge, transport } = await setup({}, { maxMessageLength: 10 });
		const send = transport.send.bind(transport);
		let unblock = () => {};
		const blocked = new Promise<void>((resolve) => { unblock = resolve; });
		transport.send = async (message) => {
			await blocked;
			return send(message);
		};
		const publish = bridge.publish("reply", "First line\nSecond line\nThird line");
		expect(bridge.disconnectAll()).toBe(1);
		unblock();

		expect(await publish).toBe(0);
		expect(transport.sent).toHaveLength(1);
		expect(await bridge.publish("digest", "summary")).toBe(0);
	});

	it("aborts an active transport send without canceling the disconnect acknowledgement", async () => {
		const { bridge, transport, host } = await setup();
		const send = transport.send.bind(transport);
		const signals: Array<AbortSignal | undefined> = [];
		transport.send = async (message, signal?: AbortSignal) => {
			signals.push(signal);
			if (message.text === "active answer" && signal !== undefined) {
				await new Promise<void>((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				});
			}
			return send(message);
		};

		const published = bridge.publish("reply", "active answer");
		await transport.inject({ text: "/disconnect" });

		expect(await published).toBe(0);
		expect(signals[0]?.aborted).toBe(true);
		expect(signals[1]).toBeUndefined();
		expect(transport.sent.map((message) => message.text)).toEqual(["This chat is no longer paired."]);
		expect(host.notifications).toEqual([]);
	});

	it("posts one card and edits it afterwards", async () => {
		const { bridge, transport, host } = await setup({}, { edit: true });
		await transport.inject({ text: "start" });
		transport.sent.length = 0;
		transport.edits.length = 0;

		bridge.beginTurn();
		await bridge.publishProgress("▶ bash");
		host.clock += 2_000;
		await bridge.publishProgress("✓ bash");

		expect(transport.sent.map((message) => message.text)).toEqual(["▶ bash"]);
		expect(transport.edits.map((message) => message.text)).toEqual(["✓ bash"]);

		// The handle stays the same across updates: that is the whole point.
		const firstEditKey = transport.edits[0]?.editKey;
		expect(firstEditKey).toMatch(/^fake-m\d+$/);
		host.clock += 2_000;
		await bridge.publishProgress("✓ read");
		expect(transport.edits[1]?.editKey).toBe(firstEditKey);
	});

	it("posts a new message when the transport cannot edit", async () => {
		const { bridge, transport, host } = await setup({}, { edit: false });
		await transport.inject({ text: "start" });
		transport.sent.length = 0;

		bridge.beginTurn();
		await bridge.publishProgress("▶ bash");
		host.clock += 2_000;
		await bridge.publishProgress("✓ bash");

		expect(transport.sent.map((message) => message.text)).toEqual(["▶ bash", "✓ bash"]);
	});

	it("throttles updates within a turn", async () => {
		const { bridge, transport, host } = await setup({ progressMinIntervalMs: 1_000 }, { edit: true });
		await transport.inject({ text: "start" });
		transport.sent.length = 0;

		bridge.beginTurn();
		expect(await bridge.publishProgress("▶ bash")).toBe(1);
		expect(await bridge.publishProgress("▶ read")).toBe(0);
		host.clock += 1_000;
		expect(await bridge.publishProgress("✓ read")).toBe(1);
	});

	it("always publishes the first update of a turn", async () => {
		const { bridge, host } = await setup({ progressMinIntervalMs: 60_000 }, { edit: true });
		bridge.beginTurn();
		host.clock += 10;
		expect(await bridge.publishProgress("▶ bash")).toBe(1);
	});

	it("starts a new card on the next turn", async () => {
		const { bridge, transport } = await setup({}, { edit: true });
		await transport.inject({ text: "start" });
		transport.sent.length = 0;
		transport.edits.length = 0;

		bridge.beginTurn();
		await bridge.publishProgress("▶ bash");
		bridge.beginTurn();
		await bridge.publishProgress("▶ bash");

		expect(transport.sent).toHaveLength(2);
		expect(transport.edits).toHaveLength(0);
	});

	it("falls back to a new message when the edit is rejected", async () => {
		const { bridge, transport, host } = await setup({}, { edit: true });
		await transport.inject({ text: "start" });
		transport.sent.length = 0;

		bridge.beginTurn();
		await bridge.publishProgress("▶ bash");
		transport.failEdits = true;
		host.clock += 2_000;
		await bridge.publishProgress("✓ bash");

		expect(transport.sent.map((message) => message.text)).toEqual(["▶ bash", "✓ bash"]);
		expect(transport.edits).toHaveLength(0);
	});

	it("never posts a progress card to a paused conversation", async () => {
		const { bridge, transport } = await setup({}, { edit: true });
		await transport.inject({ text: "start" });
		await transport.inject({ text: "/pause" });
		transport.sent.length = 0;

		bridge.beginTurn();
		expect(await bridge.publishProgress("▶ bash")).toBe(0);
		expect(transport.sent).toEqual([]);
	});
});

describe("Bridge — turn start", () => {
	it("posts a thinking card and still lets the first tool update through", async () => {
		const { bridge, transport } = await setup({ progressMinIntervalMs: 60_000 }, { edit: true });
		await transport.inject({ text: "start" });
		transport.sent.length = 0;
		transport.edits.length = 0;

		bridge.beginTurn();
		expect(await bridge.publishTurnStart()).toBe(1);
		expect(await bridge.publishProgress("▶ bash")).toBe(1);

		expect(transport.sent.map((message) => message.text)).toEqual(["thinking…"]);
		expect(transport.edits.map((message) => message.text)).toEqual(["▶ bash"]);
	});

	it("does not post a turn-start card to a paused conversation", async () => {
		const { bridge, transport } = await setup({}, { edit: true });
		await transport.inject({ text: "start" });
		await transport.inject({ text: "/pause" });
		transport.sent.length = 0;

		bridge.beginTurn();
		expect(await bridge.publishTurnStart()).toBe(0);
		expect(transport.sent).toEqual([]);
	});
});

describe("Bridge — typing hint", () => {
	it("hints typing when a prompt is forwarded", async () => {
		const { transport } = await setup();
		await transport.inject({ text: "do work" });
		expect(transport.typingCalls).toEqual(["conv-1"]);
	});

	it("hints typing on every delivered progress update", async () => {
		const { bridge, transport } = await setup();
		await transport.inject({ text: "start" });
		transport.typingCalls.length = 0;

		bridge.beginTurn();
		await bridge.publishProgress("▶ bash");
		expect(transport.typingCalls).toEqual(["conv-1"]);
	});

	it("does not hint typing when the transport has no indicator", async () => {
		const { host, transport } = await setup({}, {}, { typing: false });
		expect(transport.typing).toBeUndefined();
		await transport.inject({ text: "do work" });
		expect(host.prompts).toEqual([{ text: "do work" }]);
	});

	it("keeps delivering when the typing hint rejects", async () => {
		const { host, transport } = await setup();
		transport.typing = () => Promise.reject(new Error("rate limited"));
		await transport.inject({ text: "do work" });
		expect(host.prompts).toEqual([{ text: "do work" }]);
		expect(host.notifications).toEqual([]);
	});
});

describe("Bridge — publish", () => {
	it("delivers progress to remembered conversations", async () => {
		const { bridge, transport } = await setup();
		await transport.inject({ text: "start" });
		transport.sent.length = 0;

		const delivered = await bridge.publish("progress", "working…");
		expect(delivered).toBe(1);
		expect(transport.lastSent?.text).toBe("working…");
		expect(transport.lastSent?.kind).toBe("progress");
	});

	it("skips paused conversations", async () => {
		const { bridge, transport } = await setup();
		await transport.inject({ text: "start" });
		await transport.inject({ text: "/pause" });
		transport.sent.length = 0;

		expect(await bridge.publish("progress", "working…")).toBe(0);
		expect(transport.sent).toEqual([]);
	});

	it("does not deliver anywhere before the first authenticated message", async () => {
		const { bridge, transport } = await setup({}, {}, { pair: false });
		expect(await bridge.publish("progress", "nobody is listening")).toBe(0);
		expect(transport.sent).toEqual([]);
	});
});

describe("Bridge — lifecycle", () => {
	it("rejects a duplicate transport id", async () => {
		const { bridge } = await setup();
		await expect(bridge.register(new FakeTransport())).rejects.toThrow(/already registered/);
	});

	it("starts and stops registered transports", async () => {
		const { bridge, transport } = await setup();
		expect(transport.started).toBe(true);
		await bridge.stop();
		expect(transport.started).toBe(false);
		expect(bridge.transportIds).toEqual([]);
	});

	it("records a transport that fails to start instead of throwing", async () => {
		const host = new FakeHost();
		const bridge = new Bridge({ host });
		await bridge.register(new FailingTransport("bad token"));

		expect(bridge.transportIds).toEqual(["failing"]);
		expect(host.notifications.join("\n")).toContain("failing failed to start: bad token");
		expect(bridge.diagnostics()).toEqual([{ id: "failing", status: "error", detail: "bad token" }]);
	});

	it("keeps running when one transport fails to stop", async () => {
		const host = new FakeHost();
		const bridge = new Bridge({ host });
		const healthy = new FakeTransport();
		await bridge.register(healthy);
		await bridge.register(new FailingStopTransport());

		await bridge.stop();
		expect(healthy.started).toBe(false);
		expect(bridge.transportIds).toEqual([]);
	});

	it("reports running transports and their own diagnostics", async () => {
		const host = new FakeHost();
		const bridge = new Bridge({ host });
		await bridge.register(new DiagnosingTransport());
		expect(bridge.diagnostics()).toEqual([{ id: "diagnosing", status: "running", detail: "connected as bot#1" }]);
	});

	it("reports a running transport with no diagnostics detail", async () => {
		const { bridge } = await setup();
		expect(bridge.diagnostics()).toEqual([{ id: "fake", status: "running" }]);
	});
});

describe("Bridge — remote rate limit", () => {
	it("throttles a prompt burst and notifies once", async () => {
		const { host, transport } = await setup({ rateLimit: { promptsPerMinute: 2, commandsPerMinute: 60 } });

		for (let i = 0; i < 5; i++) await transport.inject({ text: `prompt ${i}` });

		expect(host.prompts).toHaveLength(2);
		expect(transport.sent.filter((message) => message.text.includes("Too many"))).toHaveLength(1);
	});

	it("refills tokens as time passes", async () => {
		const { host, transport } = await setup({ rateLimit: { promptsPerMinute: 1, commandsPerMinute: 60 } });
		await transport.inject({ text: "one" });
		await transport.inject({ text: "two" });
		expect(host.prompts).toHaveLength(1);

		host.clock += 60_000;
		await transport.inject({ text: "three" });
		expect(host.prompts).toHaveLength(2);
	});

	it("limits each identity independently", async () => {
		const { host, transport } = await setup({
			allowUsers: ["fake:user-2"],
			rateLimit: { promptsPerMinute: 1, commandsPerMinute: 60 },
		});

		await transport.inject({ text: "a", userId: "user-1" });
		await transport.inject({ text: "b", userId: "user-2" });

		expect(host.prompts).toHaveLength(2);
	});

	it("still answers commands when prompts are throttled", async () => {
		const { transport } = await setup({ rateLimit: { promptsPerMinute: 1, commandsPerMinute: 60 } });
		await transport.inject({ text: "one" });
		await transport.inject({ text: "two" });

		await transport.inject({ text: "/status" });

		expect(transport.lastSent?.text).toContain("pi-bot-connect status");
	});
});

describe("Bridge — audit trail", () => {
	it("records a pairing without the code", async () => {
		const sink = new MemoryLogSink();
		const host = new FakeHost();
		host.logger = createLogger("test", sink, "debug");
		const bridge = new Bridge({ host, store: new MemoryBridgeStore() });
		const transport = new FakeTransport();
		await bridge.register(transport);

		await transport.inject({ text: "hello" });
		await transport.inject({ text: "000000" });

		const text = sink.lines.join("\n");
		expect(text).toContain("paired");
		expect(text).toContain("fake:user-1");
		expect(text).not.toContain("000000");
	});

	it("records a remote command by name", async () => {
		const sink = new MemoryLogSink();
		const host = new FakeHost();
		host.logger = createLogger("test", sink, "debug");
		const bridge = new Bridge({ host, config: { requirePairing: false } });
		const transport = new FakeTransport();
		await bridge.register(transport);

		await transport.inject({ text: "/status" });

		const text = sink.lines.join("\n");
		expect(text).toContain("remote command");
		expect(text).toContain("status");
	});
});

describe("Bridge — snapshot", () => {
	it("describes transports, trust, pause state and pending pairings", async () => {
		const { bridge, transport } = await setup({}, {}, { pair: false });
		let snapshot = bridge.snapshot();
		expect(snapshot).toEqual({ transports: ["fake"], trusted: [], paused: [], pending: [], conversations: 0 });

		await transport.inject({ text: "hello" });
		snapshot = bridge.snapshot();
		expect(snapshot.pending).toHaveLength(1);
		expect(snapshot.pending[0]?.key).toBe("fake:conv-1");
		expect(snapshot.pending[0]?.code).toBe("000000");

		await transport.inject({ text: "000000" });
		await transport.inject({ text: "/pause" });
		snapshot = bridge.snapshot();
		expect(snapshot.trusted).toEqual(["fake:user-1"]);
		expect(snapshot.paused).toEqual(["fake:conv-1"]);
		expect(snapshot.pending).toEqual([]);
		expect(snapshot.conversations).toBe(1);
	});
});

/**
 * Two pi processes in two terminals is normal. The second one cannot own the
 * bot credential, and that is not a failure: it is standby, and it takes over
 * when the first process lets go.
 */
describe("Bridge — multi-instance standby", () => {
	/** Holds the credential until `released` flips, then starts for real. */
	class ContendedTransport implements Transport {
		readonly id = "discord";
		readonly capabilities = FAKE_CAPABILITIES;
		started = false;
		attempts = 0;
		released = false;
		/** Set to change how the next start attempt fails. */
		failWith: unknown = null;
		/** When set, a successful start waits for it (to model a slow takeover). */
		gate: Promise<void> | null = null;
		stopCalls = 0;
		sendCalls = 0;

		async start(): Promise<void> {
			this.attempts++;
			if (this.released && this.failWith === null) {
				if (this.gate !== null) await this.gate;
				this.started = true;
				return;
			}
			const error = new Error("lock held by pid 86946 on gram15 (held for 0m)");
			error.name = "LockHeldError";
			Object.assign(error, { holder: { pid: 86946, host: "gram15" } });
			return Promise.reject(this.failWith ?? error);
		}

		async stop(): Promise<void> {
			this.stopCalls++;
			this.started = false;
		}

		send(): Promise<SendReceipt> {
			this.sendCalls++;
			return Promise.resolve({ messageId: "1" });
		}
	}

	function flush(): Promise<void> {
		return new Promise((resolve) => setImmediate(resolve));
	}

	interface RetryHarness {
		readonly bridge: Bridge;
		readonly host: FakeHost;
		readonly transport: ContendedTransport;
		/** Fires every timer the bridge scheduled, in order. */
		readonly timers: Array<() => void>;
		/** Cancellation calls made by the bridge. */
		readonly cancelled: number[];
		readonly delays: number[];
	}

	async function setupRetry(): Promise<RetryHarness> {
		const host = new FakeHost();
		const timers: Array<() => void> = [];
		const cancelled: number[] = [];
		const delays: number[] = [];
		let sequence = 0;
		const bridge = new Bridge({
			host,
			standbyRetryMs: 15_000,
			standbyTimer: (run, delayMs) => {
				const id = sequence++;
				timers.push(run);
				delays.push(delayMs);
				return () => cancelled.push(id);
			},
		});
		const transport = new ContendedTransport();
		await bridge.register(transport);
		return { bridge, host, transport, timers, cancelled, delays };
	}

	it("calls a held credential standby instead of a start failure", async () => {
		const { bridge } = await setupRetry();
		expect(bridge.diagnostics()[0]?.status).toBe("standby");
	});

	it("keeps a held credential out of the notification area", async () => {
		const { host } = await setupRetry();
		expect(host.notificationLevels).toEqual([]);
	});

	it("does not attempt automatic delivery from a standby session with saved chats", async () => {
		const { bridge, host, transport } = await setupRetry();
		bridge.store.rememberConversation({ transport: "discord", conversationId: "saved" });
		await bridge.publishTurnStart();
		await bridge.publish("reply", "finished");
		expect(transport.sendCalls).toBe(0);
		expect(host.notifications).toEqual([]);
	});

	it("does not notify on standby", async () => {
		const { host } = await setupRetry();
		expect(host.notifications).toEqual([]);
	});

	it("reports standby in diagnostics, not running", async () => {
		const { bridge } = await setupRetry();
		expect(bridge.diagnostics()).toEqual([
			{ id: "discord", status: "standby", detail: "pid 86946 on gram15 owns this bot; retrying every 15s" },
		]);
	});

	it("keeps a standby transport out of the running list", async () => {
		const { bridge } = await setupRetry();
		expect(bridge.runningTransportIds).toEqual([]);
	});

	it("schedules a takeover attempt at the configured cadence", async () => {
		const { delays, timers } = await setupRetry();
		expect(delays).toEqual([15_000]);
		expect(timers).toHaveLength(1);
	});

	it("does not schedule a retry for a credential that is simply wrong", async () => {
		const host = new FakeHost();
		const timers: Array<() => void> = [];
		const bridge = new Bridge({
			host,
			standbyTimer: (run) => {
				timers.push(run);
				return () => undefined;
			},
		});
		await bridge.register(new FailingTransport("bad token"));

		expect(timers).toHaveLength(0);
		expect(host.notificationLevels).toEqual(["error"]);
	});

	it("takes the bot over when the other process releases it", async () => {
		const { bridge, host, transport } = await setupRetry();
		transport.released = true;

		await bridge.retryStandby();

		expect(transport.started).toBe(true);
		expect(bridge.diagnostics()).toEqual([{ id: "discord", status: "running" }]);
		expect(bridge.runningTransportIds).toEqual(["discord"]);
		expect(host.notifications).toEqual([]);
	});

	it("tells the host so the footer stops saying standby", async () => {
		const { bridge, host, transport } = await setupRetry();
		transport.released = true;

		await bridge.retryStandby();

		expect(host.stateChanges).toEqual(["discord"]);
	});

	it("takes over on the scheduled timer, not only by hand", async () => {
		const { transport, timers } = await setupRetry();
		transport.released = true;

		timers[0]?.();
		await flush();

		expect(transport.started).toBe(true);
	});

	it("does not notify on failed retries", async () => {
		const { bridge, host } = await setupRetry();
		const before = host.notifications.length;
		await bridge.retryStandby();
		await bridge.retryStandby();
		expect(host.notifications.length).toBe(before);
	});

	it("keeps retrying after a failed takeover", async () => {
		const { bridge, transport, timers } = await setupRetry();
		await bridge.retryStandby();
		expect(transport.attempts).toBe(2);
		expect(timers).toHaveLength(2);
	});

	it("reports an error when the credential is ours but the start still fails", async () => {
		const { bridge, host, transport } = await setupRetry();
		transport.failWith = new Error("discord gateway rejected the token");

		await bridge.retryStandby();

		expect(bridge.diagnostics()).toEqual([
			{ id: "discord", status: "error", detail: "discord gateway rejected the token" },
		]);
		expect(host.notificationLevels.at(-1)).toBe("error");
		expect(host.notifications.at(-1)).toBe("discord failed to start: discord gateway rejected the token");
	});

	it("stops scheduling takeover attempts once the bridge stops", async () => {
		const { bridge, cancelled, timers } = await setupRetry();
		await bridge.stop();
		expect(cancelled).toEqual([0]);
		expect(timers).toHaveLength(1);
	});

	it("gives the credential back when shutdown races a takeover", async () => {
		const { bridge, transport } = await setupRetry();
		let release: () => void = () => undefined;
		transport.gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		transport.released = true;

		const takeover = bridge.retryStandby();
		await bridge.stop();
		release();
		await takeover;

		// The session is gone, so nothing may keep the bot (or its lock) alive.
		expect(transport.started).toBe(false);
		expect(transport.stopCalls).toBeGreaterThanOrEqual(2);
	});

	it("does not start a standby transport after the bridge stopped", async () => {
		const { bridge, transport } = await setupRetry();
		transport.released = true;
		await bridge.stop();
		await bridge.retryStandby();
		expect(transport.started).toBe(false);
	});
});

describe("Bridge — operator-visible failures", () => {
	it("notifies once for a transport failure and resets after recovery", async () => {
		const host = new FakeHost();
		const bridge = new Bridge({ host });
		let report: ((status: "error" | "running") => void) | undefined;
		const transport: Transport = {
			id: "discord", capabilities: FAKE_CAPABILITIES,
			start(_handler, onHealthChange) { report = onHealthChange; return Promise.resolve(); },
			stop() { return Promise.resolve(); },
			send() { return Promise.resolve({ messageId: "1" }); },
		};
		await bridge.register(transport);
		report?.("error");
		report?.("error");
		expect(host.notifications).toEqual(["discord: connection unavailable; run /connect doctor."]);
		expect(bridge.diagnostics()[0]?.status).toBe("error");
		report?.("running");
		report?.("error");
		expect(host.notifications).toHaveLength(2);
		await bridge.stop();
		report?.("error");
		expect(host.notifications).toHaveLength(2);
	});

	it("notifies once for consecutive send failures and resets on success", async () => {
		const host = new FakeHost();
		const bridge = new Bridge({ host });
		let fail = true;
		await bridge.register({
			id: "discord", capabilities: FAKE_CAPABILITIES,
			start() { return Promise.resolve(); }, stop() { return Promise.resolve(); },
			send() { return fail ? Promise.reject(new Error("secret in error")) : Promise.resolve({ messageId: "1" }); },
		});
		const request = { transport: "discord", conversationId: "chat", kind: "reply" as const, text: "hello" };
		await bridge.send(request);
		await bridge.send(request);
		expect(host.notifications).toEqual(["discord: message delivery failed; run /connect doctor."]);
		expect(bridge.diagnostics()[0]?.status).toBe("error");
		expect(bridge.diagnostics()[0]?.detail).toContain("message delivery failed");
		fail = false;
		await bridge.send(request);
		expect(bridge.diagnostics()[0]?.status).toBe("running");
		fail = true;
		await bridge.send(request);
		expect(host.notifications).toHaveLength(2);
		await bridge.stop();
	});
});
