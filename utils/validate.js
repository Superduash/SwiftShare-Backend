// Type guards for untrusted input (socket payloads, JSON bodies).
// Mongo treats objects like {"$ne": ""} as query operators, so every value that
// reaches a query must be proven to be a plain string first.

function asString(value, maxLength = 256) {
	if (typeof value !== "string") return "";
	const trimmed = value.trim();
	return trimmed.length > 0 && trimmed.length <= maxLength ? trimmed : "";
}

const TOKEN_MAX = 128;
function asToken(value) {
	const token = asString(value, TOKEN_MAX);
	return /^[A-Za-z0-9_.:-]+$/.test(token) ? token : "";
}

function asCode(value) {
	const code = asString(value, 16).toUpperCase();
	return /^[A-Z0-9]{6}$/.test(code) ? code : "";
}

module.exports = { asString, asToken, asCode, TOKEN_MAX };
