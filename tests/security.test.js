// Regression tests for the v0.8.5 security fixes (see CHANGELOG / plan IDs).
const request = require("supertest");
const { app } = require("../server");
const UploadSession = require("../models/UploadSession");
const { asToken, asCode } = require("../utils/validate");
const { getClientIp, getSubnet, subnetMatchRegex, contentDisposition, validateOwnershipToken, isBlockedExtension } = require("../utils/helpers");
const { sign, verify, issueDownloadTicket, isValidDownloadTicket } = require("../utils/signedToken");
const { classifyPreview } = require("../routes/download");
const { matchTOTPStep, generateHOTP, generateSecret, base32Decode } = require("../utils/totp");
const { schemas } = require("../utils/schemas");

function fakeReq({ headers = {}, ip = "", remoteAddress = "" } = {}) {
	const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
	return { headers: lower, ip, socket: { remoteAddress }, get: (name) => lower[String(name).toLowerCase()] };
}

describe("C1: /upload/complete only accepts files from its /init session", () => {
	const originalFindOne = UploadSession.findOne;
	afterEach(() => { UploadSession.findOne = originalFindOne; });

	it("rejects a completion with no session", async () => {
		UploadSession.findOne = jest.fn(() => ({ lean: jest.fn().mockResolvedValue(null) }));
		const res = await request(app).post("/api/upload/complete")
			.send({ code: "123456", files: [{ key: "transfers/999999/someone-elses-file" }] });
		expect(res.status).toBe(400);
	});

	it("rejects keys that were not issued by /init", async () => {
		UploadSession.findOne = jest.fn(() => ({
			lean: jest.fn().mockResolvedValue({ _id: "s1", code: "123456", status: "pending", files: [{ key: "transfers/123456/a", size: 5 }] }),
		}));
		const res = await request(app).post("/api/upload/complete")
			.send({ code: "123456", files: [{ key: "transfers/777777/stolen" }] });
		expect(res.status).toBe(400);
	});

	it("rejects malformed bodies before touching storage", async () => {
		const res = await request(app).post("/api/upload/complete").send({ files: [{ key: { $ne: "" } }] });
		expect(res.status).toBe(400);
	});

	it("blocks executable extensions at /init", () => {
		for (const name of ["a.exe", "a.msi", "a.hta", "a.lnk", "a.apk", "a.dmg"]) {
			expect(isBlockedExtension(name)).toBe(true);
		}
	});
});

describe("C2: socket and token inputs are strings, never query operators", () => {
	it("asToken drops objects and odd characters", () => {
		expect(asToken({ $ne: "" })).toBe("");
		expect(asToken(["a"])).toBe("");
		expect(asToken("a".repeat(200))).toBe("");
		expect(asToken("abc-DEF_123")).toBe("abc-DEF_123");
	});

	it("asCode only returns 6-character codes", () => {
		expect(asCode({ $gt: "" })).toBe("");
		expect(asCode("12345")).toBe("");
		expect(asCode("123456")).toBe("123456");
	});

	it("zod schemas reject operator objects", () => {
		expect(schemas.verifyPassword.safeParse({ password: { $ne: "" } }).success).toBe(false);
		expect(schemas.verifyPassword.safeParse({ password: "hunter2" }).success).toBe(true);
		expect(schemas.textShare.safeParse({ content: "hi", burnAfterDownload: "true" }).success).toBe(true);
	});

	it("verify-password rejects an object password with 400", async () => {
		const res = await request(app).post("/api/transfer/123456/verify-password").send({ password: { $ne: "" } });
		expect(res.status).toBe(400);
	});
});

describe("H2/H3: client IP and network matching", () => {
	it("ignores invalid CF-Connecting-IP values", () => {
		expect(getClientIp(fakeReq({ headers: { "CF-Connecting-IP": "8" }, ip: "203.0.113.9" }))).toBe("203.0.113.9");
		expect(getClientIp(fakeReq({ headers: { "CF-Connecting-IP": "not-an-ip" } }))).toBe("");
	});

	it("uses a valid CF-Connecting-IP", () => {
		expect(getClientIp(fakeReq({ headers: { "CF-Connecting-IP": "198.51.100.4" }, ip: "10.0.0.1" }))).toBe("198.51.100.4");
	});

	it("matches IPv4 exactly and IPv6 by /64", () => {
		expect(getSubnet("198.51.100.4")).toBe("198.51.100.4");
		expect(getSubnet("8")).toBe("");
		expect(getSubnet("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2:");
		const v4 = new RegExp(subnetMatchRegex("198.51.100.4"));
		expect(v4.test("198.51.100.4")).toBe(true);
		expect(v4.test("198.51.100.44")).toBe(false);
	});
});

describe("H4: preview never serves active content", () => {
	it("downgrades html, svg, js and xml to plain text", () => {
		for (const type of ["text/html", "image/svg+xml", "application/javascript", "application/xhtml+xml", "text/xml"]) {
			expect(classifyPreview(type)).toEqual({ kind: "text", contentType: "text/plain; charset=utf-8" });
		}
	});

	it("keeps images, video and pdf inline", () => {
		expect(classifyPreview("image/png").kind).toBe("inline");
		expect(classifyPreview("video/mp4").kind).toBe("inline");
		expect(classifyPreview("application/pdf").kind).toBe("inline");
		expect(classifyPreview("application/x-msdownload").kind).toBe("attachment");
	});
});

describe("H5: signed download tickets", () => {
	const transfer = { _id: "65f0c0ffee0000000000abcd", code: "123456" };

	it("accepts a fresh ticket for the same transfer only", () => {
		const ticket = issueDownloadTicket(transfer);
		expect(isValidDownloadTicket(ticket, transfer)).toBe(true);
		expect(isValidDownloadTicket(ticket, { ...transfer, code: "654321" })).toBe(false);
		expect(isValidDownloadTicket(ticket, { ...transfer, _id: "65f0c0ffee0000000000ffff" })).toBe(false);
	});

	it("rejects tampered and expired tickets", () => {
		const ticket = issueDownloadTicket(transfer);
		const [body, mac] = ticket.split(".");
		const forged = Buffer.from(JSON.stringify({ t: "dl", id: transfer._id, c: "999999", exp: Date.now() + 1e6 })).toString("base64url");
		expect(verify(`${forged}.${mac}`)).toBeNull();
		expect(verify(`${body}.x${mac.slice(1)}`)).toBeNull();
		expect(verify(sign({ t: "dl" }, -1000))).toBeNull();
		expect(verify({ toString: () => ticket })).toBeNull();
	});
});

describe("M1: Content-Disposition handles any filename", () => {
	it("adds an RFC 5987 name and an ASCII fallback", () => {
		const header = contentDisposition("attachment", "résumé 📄 \"final\".pdf");
		expect(header).toMatch(/^attachment; filename="[\x20-\x7e]+"; filename\*=UTF-8''/);
		expect(header).not.toMatch(/[^\x20-\x7e]/);
		expect(() => require("http").validateHeaderValue("Content-Disposition", header)).not.toThrow();
	});
});

describe("M2: TOTP codes are tied to a time step", () => {
	it("returns the matched step so callers can refuse replays", () => {
		const secret = generateSecret(20);
		const step = Math.floor(Date.now() / 1000 / 30);
		const code = generateHOTP(base32Decode(secret), step);
		expect(matchTOTPStep(code, secret)).toBe(step);
		expect(matchTOTPStep("000000x", secret)).toBe(-1);
	});
});

describe("M3: ownership checks fail closed", () => {
	it("an empty stored token never matches", () => {
		const req = fakeReq({ headers: { "x-ownership-token": "" } });
		expect(validateOwnershipToken({ ownershipToken: "" }, req)).toBe(false);
		expect(validateOwnershipToken({}, fakeReq())).toBe(false);
	});
});

describe("Low: client error reports are capped", () => {
	it("rejects bodies over 16 KB", async () => {
		const res = await request(app).post("/api/client-error").send({ message: "x".repeat(20 * 1024) });
		expect(res.status).toBe(413);
	});

	it("reports version on /api/ping", async () => {
		const res = await request(app).get("/api/ping");
		expect(res.status).toBe(200);
		expect(res.body.version).toBe(require("../package.json").version);
	});
});
