import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DiscordRest } from "./rest.js";

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

describe("DiscordRest — typing indicator", () => {
	it("sends a User-Agent built from the package manifest", async () => {
		const manifest = JSON.parse(
			readFileSync(fileURLToPath(new URL("../../../package.json", import.meta.url)), "utf8"),
		) as { version: string };
		let seen: string | undefined;
		const rest = new DiscordRest({
			token: "test-token",
			fetchImpl: (_input, init) => {
				seen = new Headers(init?.headers).get("user-agent") ?? undefined;
				return Promise.resolve(new Response(null, { status: 204 }));
			},
		});

		await rest.triggerTyping("chan-1");

		expect(seen).toBe(`DiscordBot (https://github.com/wkqco33/pi-bot-connect, ${manifest.version})`);
	});

	it("POSTs to the channel typing endpoint", async () => {
		const calls: Array<{ url: string; method: string }> = [];
		const rest = new DiscordRest({
			token: "test-token",
			fetchImpl: (input, init) => {
				calls.push({ url: String(input), method: init?.method ?? "GET" });
				return Promise.resolve(new Response(null, { status: 204 }));
			},
		});

		await rest.triggerTyping("chan 1");

		expect(calls).toEqual([
			{ url: "https://discord.com/api/v10/channels/chan%201/typing", method: "POST" },
		]);
	});

	it("surfaces a failure status instead of swallowing it", async () => {
		const rest = new DiscordRest({
			token: "test-token",
			fetchImpl: () =>
				Promise.resolve(
					new Response('{"message":"Missing Permissions"}', {
						status: 403,
						headers: { "content-type": "application/json" },
					}),
				),
		});

		await expect(rest.triggerTyping("chan-1")).rejects.toThrow(/403/);
	});
});

describe("DiscordRest — resilience", () => {
	it.each([429, 503])("cancels a message retry after HTTP %i", async (status) => {
		const canceled = new AbortController();
		const reason = new Error("disconnected");
		let fetches = 0;
		let fetchSignal: AbortSignal | null | undefined;
		let retrySignal: AbortSignal | undefined;
		const rest = new DiscordRest({
			token: "fixture",
			delayImpl: (_ms: number, signal?: AbortSignal) => {
				retrySignal = signal;
				canceled.abort(reason);
				return Promise.resolve();
			},
			fetchImpl: (_input, init) => {
				fetchSignal = init?.signal;
				return Promise.resolve(++fetches === 1 ? jsonResponse({ retry_after: 1 }, status) : jsonResponse({ id: "2" }));
			},
		});

		await expect(rest.createMessage("chat", "answer", canceled.signal)).rejects.toBe(reason);
		expect(fetchSignal?.reason).toBe(reason);
		expect(retrySignal).toBe(canceled.signal);
		expect(fetches).toBe(1);
	});

	it("passes an abort signal so a hung request cannot block a turn", async () => {
		let seen: AbortSignal | null | undefined;
		const rest = new DiscordRest({
			token: "test-token",
			fetchImpl: (_input, init) => {
				seen = init?.signal;
				return Promise.resolve(jsonResponse({ id: "1", username: "bot" }));
			},
		});

		await rest.getBotIdentity();

		expect(seen).toBeInstanceOf(AbortSignal);
	});

	it("aborts a request that exceeds the timeout", async () => {
		const rest = new DiscordRest({
			token: "test-token",
			timeoutMs: 5,
			fetchImpl: (_input, init) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
				}),
		});

		await expect(rest.getBotIdentity()).rejects.toThrow(/could not be sent/);
	});

	it("retries a 503 and then succeeds", async () => {
		const statuses = [503, 200];
		const delays: number[] = [];
		const rest = new DiscordRest({
			token: "test-token",
			delayImpl: (ms) => {
				delays.push(ms);
				return Promise.resolve();
			},
			fetchImpl: () => {
				const status = statuses.shift() ?? 200;
				return Promise.resolve(status === 200 ? jsonResponse({ id: "1", username: "bot" }) : jsonResponse({ message: "upstream" }, status));
			},
		});

		const identity = await rest.getBotIdentity();

		expect(identity.id).toBe("1");
		expect(delays).toHaveLength(1);
	});

	it("surfaces a persistent 5xx after retrying", async () => {
		let calls = 0;
		const rest = new DiscordRest({
			token: "test-token",
			delayImpl: () => Promise.resolve(),
			fetchImpl: () => {
				calls++;
				return Promise.resolve(jsonResponse({ message: "boom" }, 502));
			},
		});

		await expect(rest.getBotIdentity()).rejects.toThrow(/502/);
		expect(calls).toBe(2);
	});

	it("retries a network failure", async () => {
		let calls = 0;
		const rest = new DiscordRest({
			token: "test-token",
			delayImpl: () => Promise.resolve(),
			fetchImpl: () => {
				calls++;
				if (calls === 1) return Promise.reject(new Error("ECONNRESET"));
				return Promise.resolve(jsonResponse({ id: "1", username: "bot" }));
			},
		});

		const identity = await rest.getBotIdentity();

		expect(identity.id).toBe("1");
	});

	it("does not retry a 4xx", async () => {
		let calls = 0;
		const rest = new DiscordRest({
			token: "test-token",
			delayImpl: () => Promise.resolve(),
			fetchImpl: () => {
				calls++;
				return Promise.resolve(jsonResponse({ message: "Missing Permissions" }, 403));
			},
		});

		await expect(rest.getBotIdentity()).rejects.toThrow(/403/);
		expect(calls).toBe(1);
	});
});
