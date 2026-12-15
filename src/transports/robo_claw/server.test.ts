import { describe, expect, it } from "vitest";
import type { RoboClawChatMessage } from "./normalize.js";
import {
	DefaultGrpcServerAdapter,
	metadataToRecord,
	wrapGrpcStreamCall,
	type GrpcRawCall,
} from "./server.js";

interface RawCallState {
	readonly call: GrpcRawCall;
	readonly listeners: Record<string, Array<(...args: unknown[]) => void>>;
	readonly written: RoboClawChatMessage[];
	ended: boolean;
	destroyedWith: Error | undefined;
}

function rawCall(rawMetadata: Record<string, unknown> = {}): RawCallState {
	const listeners: Record<string, Array<(...args: unknown[]) => void>> = { data: [], end: [], error: [] };
	const state: RawCallState = {
		call: undefined as unknown as GrpcRawCall,
		listeners,
		written: [],
		ended: false,
		destroyedWith: undefined,
	};
	const call: GrpcRawCall = {
		metadata: { getMap: () => rawMetadata },
		on: (
			event: "data" | "end" | "error",
			listener: ((msg: RoboClawChatMessage) => void) | (() => void) | ((err: Error) => void),
		) => {
			listeners[event]?.push(listener as (...args: unknown[]) => void);
			return call;
		},
		write: (msg: RoboClawChatMessage) => {
			state.written.push(msg);
			return true;
		},
		end: () => {
			state.ended = true;
		},
		destroy: (error?: Error) => {
			state.destroyedWith = error;
		},
	};
	return Object.assign(state, { call });
}

describe("metadataToRecord", () => {
	it("keeps string metadata values unchanged", () => {
		expect(metadataToRecord({ "x-robo-claw-peer-token": "abc", room_id: "r1" })).toEqual({
			"x-robo-claw-peer-token": "abc",
			room_id: "r1",
		});
	});

	it("decodes Buffer values as UTF-8", () => {
		expect(metadataToRecord({ token: Buffer.from("secret", "utf8") })).toEqual({ token: "secret" });
	});

	it("flattens repeated metadata values and drops unsupported entries", () => {
		expect(
			metadataToRecord({
				rooms: [Buffer.from("r1"), "r2", 42],
				nested: { not: "metadata" },
			}),
		).toEqual({ rooms: ["r1", "r2"] });
	});

	it("returns an empty object for empty metadata", () => {
		expect(metadataToRecord({})).toEqual({});
	});
});

describe("wrapGrpcStreamCall", () => {
	it("maps metadata and delegates write, end and destroy", () => {
		const raw = rawCall({ room_id: "room-1" });
		const wrapped = wrapGrpcStreamCall(raw.call);

		expect(wrapped.metadata).toEqual({ room_id: "room-1" });
		wrapped.write({ content: "hello" });
		wrapped.end();
		wrapped.destroy(new Error("boom"));

		expect(raw.written).toEqual([{ content: "hello" }]);
		expect(raw.ended).toBe(true);
		expect(raw.destroyedWith?.message).toBe("boom");
	});

	it("forwards data, end and error listeners and supports chaining", () => {
		const raw = rawCall();
		const wrapped = wrapGrpcStreamCall(raw.call);
		const seen: string[] = [];

		const chained = wrapped
			.on("data", (msg) => seen.push(`data:${msg.content}`))
			.on("end", () => seen.push("end"))
			.on("error", (error) => seen.push(`error:${error.message}`));

		expect(chained).toBe(wrapped);
		for (const listener of raw.listeners.data ?? []) listener({ content: "hi" });
		for (const listener of raw.listeners.end ?? []) listener();
		for (const listener of raw.listeners.error ?? []) listener(new Error("closed"));
		expect(seen).toEqual(["data:hi", "end", "error:closed"]);
	});
});

describe("DefaultGrpcServerAdapter", () => {
	it("has an idempotent stop before start", async () => {
		const adapter = new DefaultGrpcServerAdapter();
		await expect(adapter.stop()).resolves.toBeUndefined();
		await expect(adapter.stop()).resolves.toBeUndefined();
	});
});
