const { ERROR_CODES, buildErrorResponse } = require("../utils/constants");

/**
 * Sanitize string input - remove dangerous characters (optimized)
 * @param {string} input - Input string
 * @param {number} maxLength - Maximum length
 * @returns {string} Sanitized string
 */
function sanitizeString(input, maxLength = 1000) {
	if (typeof input !== "string") {
		return "";
	}

	// Fast path: if string is clean and short, return as-is
	if (input.length <= maxLength && !/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(input)) {
		return input.trim();
	}

	// Slow path: sanitize only if needed
	let sanitized = input.replace(/[\x00-\x1F\x7F]/g, (char) => {
		// Keep newline and tab
		return char === '\n' || char === '\t' ? char : '';
	}).trim();

	// Limit length only if needed
	return sanitized.length > maxLength ? sanitized.substring(0, maxLength) : sanitized;
}

/**
 * Validate password format (optimized)
 * @param {string} password - Password
 * @returns {boolean} Valid or not
 */
function isValidPassword(password) {
	// Fast path: check type and length first
	return typeof password === "string" && password.length >= 1 && password.length <= 64 && password.indexOf("\0") === -1;
}

/**
 * Validate expiry minutes (optimized)
 * @param {number} minutes - Expiry minutes
 * @returns {boolean} Valid or not
 */
function isValidExpiryMinutes(minutes) {
	const num = typeof minutes === 'number' ? minutes : Number(minutes);
	// Single check: 0 < num <= 1440 and is finite
	return num > 0 && num <= 1440 && Number.isFinite(num);
}

/**
 * Validate and sanitize text content
 * @param {string} text - Text content
 * @param {number} maxLength - Maximum length in bytes
 * @returns {object} { valid: boolean, sanitized: string, error: string }
 */
function validateTextContent(text, maxLength = 256 * 1024) {
	if (typeof text !== "string") {
		return { valid: false, sanitized: "", error: "Text must be a string" };
	}

	// Check byte size
	const byteSize = Buffer.byteLength(text, "utf8");
	if (byteSize > maxLength) {
		return { valid: false, sanitized: "", error: `Text exceeds ${maxLength} bytes` };
	}

	// Remove null bytes
	const sanitized = text.replace(/\0/g, "");

	return { valid: true, sanitized, error: null };
}

/**
 * Middleware: Sanitize request body (optimized - only sanitize if needed)
 */
function sanitizeRequestBody(req, res, next) {
	// Fast path: skip if no body or not an object
	if (!req.body || typeof req.body !== "object") {
		return next();
	}

	// Only sanitize string fields that need it
	for (const key in req.body) {
		const value = req.body[key];
		if (typeof value === "string" && value.length > 0) {
			// Only sanitize if contains dangerous characters
			if (/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(value)) {
				req.body[key] = sanitizeString(value);
			}
		}
	}

	next();
}

module.exports = {
	sanitizeString,
	isValidPassword,
	isValidExpiryMinutes,
	validateTextContent,
	sanitizeRequestBody,
};
