import { describe, expect, it } from "vitest";
import { escapeRegExp, startsWithAny, stripLeadingMention } from "./text.js";

describe("escapeRegExp", () => {
	it("escapes every regex metacharacter", () => {
		expect(escapeRegExp("a.b*c+d?[e](f){g}|h^$\\i")).toBe("a\\.b\\*c\\+d\\?\\[e\\]\\(f\\)\\{g\\}\\|h\\^\\$\\\\i");
	});

	it("leaves plain text unchanged", () => {
		expect(escapeRegExp("piBot_1")).toBe("piBot_1");
	});
});

describe("stripLeadingMention", () => {
	it("strips a leading @mention and reports it", () => {
		expect(stripLeadingMention("@piBot run the tests", "piBot")).toEqual({
			text: "run the tests",
			mentioned: true,
		});
	});

	it("matches the mention case-insensitively", () => {
		expect(stripLeadingMention("@PIBOT, tighten it", "piBot")).toEqual({
			text: "tighten it",
			mentioned: true,
		});
	});

	it("does not strip a mention that is not at the command position", () => {
		const result = stripLeadingMention("ask @piBot to review", "piBot");
		expect(result).toEqual({ text: "ask @piBot to review", mentioned: false });
	});

	it("returns trimmed text without a mention when the bot has no username", () => {
		expect(stripLeadingMention("  @piBot hello  ", undefined)).toEqual({
			text: "@piBot hello",
			mentioned: false,
		});
	});

	it("handles an empty bot username", () => {
		expect(stripLeadingMention("@ anything", "")).toEqual({ text: "@ anything", mentioned: false });
	});

	it("does not strip a mention that only shares a prefix with the username", () => {
		const result = stripLeadingMention("@piBot2 hello", "piBot");
		expect(result.mentioned).toBe(false);
		expect(result.text).toBe("@piBot2 hello");
	});
});

describe("startsWithAny", () => {
	it("matches prefixes case-insensitively", () => {
		expect(startsWithAny("Connect status", ["/", "connect "])).toBe(true);
	});

	it("ignores empty prefixes instead of matching everything", () => {
		expect(startsWithAny("hello", [""])).toBe(false);
	});

	it("returns false when no prefix matches", () => {
		expect(startsWithAny("hello", ["/", "bot "])).toBe(false);
	});
});
