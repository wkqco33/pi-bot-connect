import { describe, expect, it } from "vitest";
import { OutboundQueue } from "./outbound-queue.js";

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

describe("OutboundQueue — ordering and isolation", () => {
	it("runs jobs for one key strictly in order", async () => {
		const queue = new OutboundQueue();
		const events: string[] = [];
		const first = deferred();

		const one = queue.push("lane", async () => {
			events.push("start:1");
			await first.promise;
			events.push("end:1");
			return true;
		});
		const two = queue.push("lane", async () => {
			events.push("start:2");
			events.push("end:2");
			return true;
		});

		await Promise.resolve();
		expect(events).toEqual(["start:1"]);

		first.resolve();
		await expect(Promise.all([one, two])).resolves.toEqual([true, true]);
		expect(events).toEqual(["start:1", "end:1", "start:2", "end:2"]);
	});

	it("drains independent lanes concurrently", async () => {
		const queue = new OutboundQueue();
		const events: string[] = [];
		const slow = deferred();

		const slowJob = queue.push("slow", async () => {
			events.push("slow:start");
			await slow.promise;
			events.push("slow:end");
			return true;
		});
		const fastJob = queue.push("fast", async () => {
			events.push("fast");
			return true;
		});

		await expect(fastJob).resolves.toBe(true);
		expect(events).toEqual(["slow:start", "fast"]);

		slow.resolve();
		await expect(slowJob).resolves.toBe(true);
		expect(events).toEqual(["slow:start", "fast", "slow:end"]);
	});
});

describe("OutboundQueue — coalescing", () => {
	it("replaces the pending tail of the same turn and resolves it as not sent", async () => {
		const queue = new OutboundQueue();
		const active = deferred();
		const runs: string[] = [];

		const running = queue.push("lane", async () => {
			runs.push("running");
			await active.promise;
			return true;
		});
		const stale = queue.push("lane", async () => {
			runs.push("stale");
			return true;
		}, 1);
		const latest = queue.push("lane", async () => {
			runs.push("latest");
			return true;
		}, 1);

		await expect(stale).resolves.toBe(false);
		active.resolve();
		await expect(running).resolves.toBe(true);
		await expect(latest).resolves.toBe(true);
		expect(runs).toEqual(["running", "latest"]);
	});

	it("keeps pending jobs from different turns", async () => {
		const queue = new OutboundQueue();
		const active = deferred();
		const runs: string[] = [];

		const running = queue.push("lane", async () => {
			await active.promise;
			return true;
		});
		const turnOne = queue.push("lane", async () => {
			runs.push("turn-1");
			return true;
		}, 1);
		const turnTwo = queue.push("lane", async () => {
			runs.push("turn-2");
			return true;
		}, 2);

		active.resolve();
		await Promise.all([running, turnOne, turnTwo]);
		expect(runs).toEqual(["turn-1", "turn-2"]);
	});
});

describe("OutboundQueue — cancellation", () => {
	it("aborts the active job and resolves it as not sent", async () => {
		const queue = new OutboundQueue();
		let seenSignal: AbortSignal | undefined;

		const active = queue.push("lane", async (signal) => {
			seenSignal = signal;
			return true;
		});

		queue.cancel("lane");
		await expect(active).resolves.toBe(false);
		expect(seenSignal?.aborted).toBe(true);
	});

	it("resolves every pending job as not sent", async () => {
		const queue = new OutboundQueue();
		const active = deferred();
		let pendingRan = 0;

		const running = queue.push("lane", async () => {
			await active.promise;
			return true;
		});
		const pendingOne = queue.push("lane", async () => {
			pendingRan++;
			return true;
		});
		const pendingTwo = queue.push("lane", async () => {
			pendingRan++;
			return true;
		});

		queue.cancel("lane");
		await expect(Promise.all([pendingOne, pendingTwo])).resolves.toEqual([false, false]);
		active.resolve();
		await expect(running).resolves.toBe(false);
		expect(pendingRan).toBe(0);
	});

	it("accepts new work after cancellation once the active job settles", async () => {
		const queue = new OutboundQueue();
		const active = deferred();

		const running = queue.push("lane", async () => {
			await active.promise;
			return true;
		});
		queue.cancel("lane");
		const next = queue.push("lane", async () => true);

		active.resolve();
		await expect(running).resolves.toBe(false);
		await expect(next).resolves.toBe(true);
	});
});

describe("OutboundQueue — capacity", () => {
	it("rejects a push when the lane already has eight pending jobs", async () => {
		const queue = new OutboundQueue();
		const active = deferred();
		const running = queue.push("lane", async () => {
			await active.promise;
			return true;
		});
		const pending: Array<Promise<boolean> | undefined> = [];
		for (let i = 0; i < 8; i++) pending.push(queue.push("lane", async () => true));
		const overflow = queue.push("lane", async () => true);

		expect(overflow).toBeUndefined();
		active.resolve();
		await expect(running).resolves.toBe(true);
		await expect(Promise.all(pending)).resolves.toEqual(new Array(8).fill(true));
	});

	it("coalescing the tail of the same turn frees capacity at the limit", async () => {
		const queue = new OutboundQueue();
		const active = deferred();
		let ran = 0;
		const running = queue.push("lane", async () => {
			await active.promise;
			return true;
		});
		const pending: Array<Promise<boolean> | undefined> = [];
		for (let i = 0; i < 7; i++) pending.push(queue.push("lane", async () => {
			ran++;
			return true;
		}, i));
		const stale = queue.push("lane", async () => true, 99);
		const replacement = queue.push("lane", async () => {
			ran++;
			return true;
		}, 99);

		expect(replacement).toBeDefined();
		await expect(stale).resolves.toBe(false);
		active.resolve();
		await expect(running).resolves.toBe(true);
		await expect(Promise.all([...pending, replacement])).resolves.toEqual(new Array(8).fill(true));
		expect(ran).toBe(8);
	});
});

describe("OutboundQueue — lane lifecycle", () => {
	it("starts a fresh lane when a second job is pushed before the first is picked up", async () => {
		const queue = new OutboundQueue();
		const runs: string[] = [];
		const one = queue.push("lane", async () => {
			runs.push("one");
			return true;
		});
		const two = queue.push("lane", async () => {
			runs.push("two");
			return true;
		});
		await expect(Promise.all([one, two])).resolves.toEqual([true, true]);
		expect(runs).toEqual(["one", "two"]);
	});

	it("deletes the lane after draining so a later push starts cleanly", async () => {
		const queue = new OutboundQueue();
		await expect(queue.push("lane", async () => true)).resolves.toBe(true);
		await expect(queue.push("lane", async () => true)).resolves.toBe(true);
	});

	it("propagates a job rejection and keeps processing later jobs", async () => {
		const queue = new OutboundQueue();
		const failed = queue.push("lane", async () => {
			throw new Error("boom");
		});
		const after = queue.push("lane", async () => true);

		await expect(failed).rejects.toThrow("boom");
		await expect(after).resolves.toBe(true);
	});
});
