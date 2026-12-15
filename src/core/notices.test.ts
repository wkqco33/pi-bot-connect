import { describe, expect, it } from "vitest";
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
} from "./notices.js";

describe("notices", () => {
	it("tells the user how many messages were dropped", () => {
		expect(truncatedNotice(3)).toBe("[truncated: 3 more message(s) were not sent]");
	});

	it("names the unknown command without inventing a behaviour", () => {
		expect(unknownCommandNotice("reboot")).toBe("Unknown command 'reboot'.");
	});

	it("never tells the model an image is present when it is not", () => {
		expect(ATTACHMENTS_UNSUPPORTED_NOTICE).toContain("describe what you need in text");
		expect(ATTACHMENT_NOT_AN_IMAGE_NOTICE).toContain("Only images");
		expect(ATTACHMENT_TOO_LARGE_NOTICE).toContain("too large");
		expect(ATTACHMENT_TOO_MANY_NOTICE).toContain("Too many attachments");
		expect(ATTACHMENT_FETCH_FAILED_NOTICE).toContain("did not send it");
	});

	it("exposes the shared pause and rate-limit notices", () => {
		expect(PAUSED_NOTICE).toContain("/resume");
		expect(RATE_LIMITED_NOTICE).toContain("Too many messages");
	});
});
