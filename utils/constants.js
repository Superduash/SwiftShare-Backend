const rawMaxFileSizeMb = Number(process.env.MAX_FILE_SIZE_MB);
const rawMaxFileCount = Number(process.env.MAX_FILE_COUNT);

const MAX_FILE_SIZE_MB = Number.isFinite(rawMaxFileSizeMb) && rawMaxFileSizeMb > 0
	? Math.min(rawMaxFileSizeMb, 100)
	: 100;
const MAX_FILE_COUNT = Number.isInteger(rawMaxFileCount) && rawMaxFileCount > 0
	? rawMaxFileCount
	: 10;
const SESSION_EXPIRY_MINUTES = Number(process.env.SESSION_EXPIRY_MINUTES) || 10;
const CODE_LENGTH = Number(process.env.CODE_LENGTH) || 6;
const CODE_CHARSET = process.env.CODE_CHARSET || "digits";

const ERROR_CODES = {
	FILE_TOO_LARGE: "FILE_TOO_LARGE",
	TOO_MANY_FILES: "TOO_MANY_FILES",
	INVALID_FILE_TYPE: "INVALID_FILE_TYPE",
	NO_FILE_UPLOADED: "NO_FILE_UPLOADED",
	TRANSFER_NOT_FOUND: "TRANSFER_NOT_FOUND",
	TRANSFER_EXPIRED: "TRANSFER_EXPIRED",
	ALREADY_DOWNLOADED: "ALREADY_DOWNLOADED",
	BURN_TRANSFER_CLAIMED: "BURN_TRANSFER_CLAIMED",
	PASSWORD_REQUIRED: "PASSWORD_REQUIRED",
	INVALID_PASSWORD: "INVALID_PASSWORD",
	REQUEST_TIMEOUT: "REQUEST_TIMEOUT",
	INVALID_CODE: "INVALID_CODE",
	INVALID_REQUEST: "INVALID_REQUEST",
	RATE_LIMIT_EXCEEDED: "RATE_LIMIT_EXCEEDED",
	ROUTE_NOT_FOUND: "ROUTE_NOT_FOUND",
	SERVER_ERROR: "SERVER_ERROR",
	UNAUTHORIZED: "UNAUTHORIZED",
	FILE_NOT_FOUND: "FILE_NOT_FOUND",
	// Backward compatibility aliases for already-written route logic.
	BLOCKED_FILE_TYPE: "INVALID_FILE_TYPE",
	CODE_NOT_FOUND: "TRANSFER_NOT_FOUND",
};

const ERROR_MESSAGES = {
	[ERROR_CODES.FILE_TOO_LARGE]: `File exceeds ${MAX_FILE_SIZE_MB}MB limit`,
	[ERROR_CODES.TOO_MANY_FILES]: `Too many files. Maximum ${MAX_FILE_COUNT} files allowed`,
	[ERROR_CODES.INVALID_FILE_TYPE]: "File type is not allowed",
	[ERROR_CODES.NO_FILE_UPLOADED]: "No file uploaded",
	[ERROR_CODES.TRANSFER_NOT_FOUND]: "Transfer code invalid or expired",
	[ERROR_CODES.TRANSFER_EXPIRED]: "Transfer code invalid or expired",
	[ERROR_CODES.ALREADY_DOWNLOADED]: "Transfer already downloaded",
	[ERROR_CODES.BURN_TRANSFER_CLAIMED]: "This burn transfer has already been claimed",
	[ERROR_CODES.PASSWORD_REQUIRED]: "Password is required",
	[ERROR_CODES.INVALID_PASSWORD]: "Invalid password",
	[ERROR_CODES.REQUEST_TIMEOUT]: "Request timed out",
	[ERROR_CODES.INVALID_CODE]: "Invalid transfer code",
	[ERROR_CODES.INVALID_REQUEST]: "Invalid request",
	[ERROR_CODES.RATE_LIMIT_EXCEEDED]: "Rate limit exceeded",
	[ERROR_CODES.ROUTE_NOT_FOUND]: "Route not found",
	[ERROR_CODES.SERVER_ERROR]: "Something went wrong on our side. Try again.",
	[ERROR_CODES.UNAUTHORIZED]: "You don't have permission to change this transfer",
	[ERROR_CODES.FILE_NOT_FOUND]: "File not found",
};

// Standard 6-digit numeric codes. Also retains backward-compatibility for
// active in-flight legacy 6-char alphanumeric or 8-10 char transfers until they expire.
const CODE_REGEX = /^(?:\d{6}|[A-Za-z0-9]{6,10})$/;

function buildErrorResponse(code, message) {
	return {
		success: false,
		error: {
			code,
			message: message || ERROR_MESSAGES[code] || ERROR_MESSAGES[ERROR_CODES.SERVER_ERROR],
		},
	};
}

module.exports = {
	MAX_FILE_SIZE_MB,
	MAX_FILE_COUNT,
	SESSION_EXPIRY_MINUTES,
	CODE_LENGTH,
	CODE_CHARSET,
	ERROR_CODES,
	ERROR_MESSAGES,
	CODE_REGEX,
	buildErrorResponse,
};
