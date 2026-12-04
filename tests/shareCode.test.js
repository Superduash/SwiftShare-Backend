const {
	generateNumericCode,
	generateUniqueCode,
} = require("../services/codeGenerator");
const { CODE_REGEX } = require("../utils/constants");
const {
	checkCodeLookupLockout,
	recordCodeLookupFailure,
	clearCodeLookupFailures,
} = require("../middleware/rateLimiter");
const Transfer = require("../models/Transfer");
const UploadSession = require("../models/UploadSession");

describe("Share Code Generation — Standard 6-Digit Numeric", () => {
	// Codes reserved by /upload/init are checked too; no reservations here.
	let originalSessionFindOne;
	beforeAll(() => {
		originalSessionFindOne = UploadSession.findOne;
		UploadSession.findOne = jest.fn().mockImplementation(() => ({
			lean: jest.fn().mockResolvedValue(null),
		}));
	});
	afterAll(() => {
		UploadSession.findOne = originalSessionFindOne;
	});

	it("generates 6-digit numeric codes with proper zero-padding", () => {
		for (let i = 0; i < 50; i++) {
			const code = generateNumericCode(6);
			expect(code).toMatch(/^\d{6}$/);
			expect(code.length).toBe(6);
		}
	});

	it("always generates strictly 6-digit numeric codes without alternative modes", async () => {
		const originalFindOne = Transfer.findOne;
		Transfer.findOne = jest.fn().mockImplementation(() => ({
			lean: jest.fn().mockResolvedValue(null),
		}));

		try {
			for (let i = 0; i < 20; i++) {
				const code = await generateUniqueCode();
				expect(code).toMatch(/^\d{6}$/);
				expect(Number(code)).toBeGreaterThanOrEqual(0);
				expect(Number(code)).toBeLessThanOrEqual(999999);
			}
		} finally {
			Transfer.findOne = originalFindOne;
		}
	});

	it("retries on active code collision and succeeds when a free code is found", async () => {
		const originalFindOne = Transfer.findOne;
		let attempts = 0;

		// Mock Transfer.findOne: simulate collision on first 2 attempts, then return null (free)
		Transfer.findOne = jest.fn().mockImplementation(() => ({
			lean: jest.fn().mockImplementation(() => {
				attempts++;
				if (attempts < 3) {
					return Promise.resolve({ code: "123456", isDeleted: false });
				}
				return Promise.resolve(null);
			}),
		}));

		try {
			const code = await generateUniqueCode();
			expect(attempts).toBe(3);
			expect(code).toMatch(/^\d{6}$/);
		} finally {
			Transfer.findOne = originalFindOne;
		}
	});

	it("throws a clean error when maximum collision retries are exhausted", async () => {
		const originalFindOne = Transfer.findOne;

		// Simulate collision on every attempt
		Transfer.findOne = jest.fn().mockImplementation(() => ({
			lean: jest.fn().mockResolvedValue({ code: "999999", isDeleted: false }),
		}));

		try {
			await expect(generateUniqueCode({ maxRetries: 5 })).rejects.toThrow(
				"Unable to generate a unique transfer code. Please try again."
			);
		} finally {
			Transfer.findOne = originalFindOne;
		}
	});
});

describe("Share Code Validation — Standard 6-digit & Backward Compatibility", () => {
	it("validates 6-digit numeric codes", () => {
		expect(CODE_REGEX.test("000000")).toBe(true);
		expect(CODE_REGEX.test("012345")).toBe(true);
		expect(CODE_REGEX.test("999999")).toBe(true);
		expect(CODE_REGEX.test("482910")).toBe(true);
	});

	it("accepts legacy 6-char alphanumeric codes for backward compatibility", () => {
		expect(CODE_REGEX.test("ABCDEF")).toBe(true);
		expect(CODE_REGEX.test("A1B2C3")).toBe(true);
		expect(CODE_REGEX.test("xyz789")).toBe(true);
	});

	it("accepts active in-flight 8-character codes for backward compatibility", () => {
		expect(CODE_REGEX.test("ABCDEF23")).toBe(true);
		expect(CODE_REGEX.test("98765432")).toBe(true);
	});

	it("rejects invalid formats and lengths", () => {
		expect(CODE_REGEX.test("12345")).toBe(false); // too short (5 chars)
		expect(CODE_REGEX.test("12345678901")).toBe(false); // too long (11 chars)
		expect(CODE_REGEX.test("123-45")).toBe(false); // symbols
		expect(CODE_REGEX.test("abc def")).toBe(false); // spaces
		expect(CODE_REGEX.test("")).toBe(false); // empty
	});
});

describe("Code Lookup Rate-Limit & Lockout Protection", () => {
	const testIp = "192.168.1.199";

	beforeEach(() => {
		clearCodeLookupFailures(testIp);
	});

	afterEach(() => {
		clearCodeLookupFailures(testIp);
	});

	it("starts unlocked for a new IP", () => {
		const status = checkCodeLookupLockout(testIp);
		expect(status.locked).toBe(false);
	});

	it("locks out IP after 5 failed lookup attempts", () => {
		for (let i = 1; i <= 4; i++) {
			recordCodeLookupFailure(testIp);
			const status = checkCodeLookupLockout(testIp);
			expect(status.locked).toBe(false);
		}

		// 5th failure triggers lockout
		const retryAfter = recordCodeLookupFailure(testIp);
		expect(retryAfter).toBeGreaterThan(0);

		const lockedStatus = checkCodeLookupLockout(testIp);
		expect(lockedStatus.locked).toBe(true);
		expect(lockedStatus.retryAfter).toBeGreaterThan(0);
	});

	it("clears failed lookup attempts on clearCodeLookupFailures", () => {
		for (let i = 0; i < 5; i++) {
			recordCodeLookupFailure(testIp);
		}
		expect(checkCodeLookupLockout(testIp).locked).toBe(true);

		clearCodeLookupFailures(testIp);
		expect(checkCodeLookupLockout(testIp).locked).toBe(false);
	});
});
