const { z } = require("zod");
const { ERROR_CODES, buildErrorResponse } = require("./constants");

// Request-shape checks for the public JSON endpoints. They are deliberately
// loose (passthrough, optional fields, strings or numbers where clients send
// either) so every payload the current and older frontends send still passes;
// what they stop is wrong types, such as objects where a string is expected.
const flag = z.union([z.boolean(), z.string().max(10), z.number()]).nullish();
const shortText = (max) => z.string().max(max).nullish();
const sizeValue = z.union([z.number(), z.string().max(20)]);

const uploadInit = z.object({
	files: z.array(z.object({
		filename: z.string().max(1024),
		size: sizeValue,
		contentType: shortText(200),
	}).passthrough()).max(100).optional(),
	filename: shortText(1024),
	size: sizeValue.optional(),
	contentType: shortText(200),
}).passthrough();

const uploadComplete = z.object({
	code: z.union([z.string().max(12), z.number()]).nullish(),
	key: shortText(512),
	files: z.array(z.object({ key: z.string().max(512) }).passthrough()).max(100).optional(),
	socketId: shortText(100),
	senderSocketId: shortText(100),
	password: shortText(256),
	passwordProtected: flag,
	burnAfterDownload: flag,
	nearbyVisible: flag,
	expiryMinutes: z.union([z.number(), z.string().max(10)]).nullish(),
}).passthrough();

const textShare = z.object({
	content: z.string().nullish(),
	title: shortText(1024),
	password: shortText(256),
	passwordProtected: flag,
	burnAfterDownload: flag,
	nearbyVisible: flag,
	expiryMinutes: z.union([z.number(), z.string().max(10)]).nullish(),
	socketId: shortText(100),
	senderSocketId: shortText(100),
}).passthrough();

const verifyPassword = z.object({
	password: z.union([z.string().max(256), z.number()]).nullish(),
}).passthrough();

function validateBody(schema) {
	return (req, res, next) => {
		const result = schema.safeParse(req.body ?? {});
		if (!result.success) {
			const field = result.error.issues[0]?.path?.join(".") || "body";
			return res.status(400).json(buildErrorResponse(ERROR_CODES.INVALID_REQUEST, `Invalid request: ${field}`));
		}
		return next();
	};
}

module.exports = {
	schemas: { uploadInit, uploadComplete, textShare, verifyPassword },
	validateBody,
};
