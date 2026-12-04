const express = require("express");
const { Readable } = require("stream");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");

const Transfer = require("../models/Transfer");
const { getObjectFromR2, getObjectHeadFromR2, deleteFilesFromR2 } = require("../services/fileManager");
const { emitToRoom, emitToRoomExcept, hashToken } = require("../config/socket");
const { streamZipFromR2 } = require("../services/zipService");
const { rateLimitDownload, rateLimitPreview, rateLimitCodeLookup, recordCodeLookupFailure } = require("../middleware/rateLimiter");
const { isValidDownloadTicket } = require("../utils/signedToken");
const { asToken } = require("../utils/validate");
const { validateCode } = require("../middleware/validateCode");
const {
	sanitizeFilename,
	getDeviceName,
	getClientIp,
	getRequestFingerprint,
	isBurnClaimOwner,
	formatBytes,
	isTransferExpired,
	validateOwnershipToken,
	contentDisposition,
} = require("../utils/helpers");
const { sanitizeString } = require("../middleware/inputValidator");
const { ERROR_CODES, buildErrorResponse } = require("../utils/constants");
const { logEvent, logError, logWarn } = require("../utils/logger");
const { recordDownload } = require("../utils/performance");

const router = express.Router();

// Exported so routes/file.js and routes/transfer.js share one password policy.
async function findTransferByCode(code) {
	let transfer = await Transfer.findOne({ code, isDeleted: false }).lean();
	if (!transfer) {
		transfer = await Transfer.findOne({ code }).sort({ createdAt: -1 }).lean();
	}
	return transfer;
}

// Allow ownership token via query string for streaming routes.
function isOwnerViaQuery(transfer, req) {
	if (validateOwnershipToken(transfer, req)) return true; // header/body path still wins first
	
	const queryToken = String(req.query?.ownershipToken || '').trim();
	const stored = String(transfer.ownershipToken || '').trim();
	if (!queryToken || !stored || queryToken.length !== stored.length) return false;
	
	try {
		const isOwner = crypto.timingSafeEqual(Buffer.from(queryToken), Buffer.from(stored));
		return isOwner;
	} catch {
		return false;
	}
}

function sendUnavailableTransferResponse(req, res, transfer) {
	if (!transfer) {
		recordCodeLookupFailure(getClientIp(req));
		return res.status(404).json(buildErrorResponse(ERROR_CODES.TRANSFER_NOT_FOUND));
	}

	if (isTransferExpired(transfer)) {
		recordCodeLookupFailure(getClientIp(req));
		return res.status(410).json(buildErrorResponse(ERROR_CODES.TRANSFER_EXPIRED));
	}

	if (transfer.isDeleted) {
		recordCodeLookupFailure(getClientIp(req));
		return res.status(410).json(buildErrorResponse(ERROR_CODES.ALREADY_DOWNLOADED));
	}

	const isSenderRequest = isOwnerViaQuery(transfer, req);

	if (transfer.burnAfterDownload && (transfer.claimantToken || transfer.burnClaimOwner) && !isSenderRequest && !isBurnClaimOwner(transfer, req)) {
		recordCodeLookupFailure(getClientIp(req));
		return res.status(410).json(buildErrorResponse(ERROR_CODES.ALREADY_DOWNLOADED));
	}

	return null;
}

function getProvidedPassword(req) {
	const headerPassword = req.get("x-transfer-password");
	if (typeof headerPassword === "string" && headerPassword.length > 0) {
		return sanitizeString(headerPassword, 64);
	}

	const queryPassword = req.query?.password;
	if (typeof queryPassword === "string" && queryPassword.length > 0) {
		return sanitizeString(queryPassword, 64);
	}

	return "";
}

const MAX_PASSWORD_ATTEMPTS = 5;
const PASSWORD_LOCK_MS = 15 * 60 * 1000;

function getProvidedTicket(req) {
	const header = req.get("x-download-ticket");
	if (typeof header === "string" && header) return header;
	return typeof req.query?.ticket === "string" ? req.query.ticket : "";
}

function lockedResponse(lockedUntil) {
	const minutes = Math.max(1, Math.ceil((new Date(lockedUntil).getTime() - Date.now()) / 60000));
	return {
		status: 429,
		body: buildErrorResponse(ERROR_CODES.INVALID_PASSWORD, `Too many wrong passwords. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`),
	};
}

// Checks a password against the transfer. Only wrong guesses are counted (media
// players send the correct password on many parallel range requests). After
// MAX_PASSWORD_ATTEMPTS wrong guesses the transfer is locked for 15 minutes.
// Per-IP rate limits on these routes bound how many guesses a burst can make.
async function verifyTransferPassword(transfer, providedPassword) {
	const now = new Date();
	const current = await Transfer.findOne(
		{ _id: transfer._id },
		{ passwordHash: 1, passwordAttempts: 1, passwordLockedUntil: 1 },
	).lean();
	if (!current) {
		return { ok: false, error: { status: 404, body: buildErrorResponse(ERROR_CODES.TRANSFER_NOT_FOUND) } };
	}
	if (current.passwordLockedUntil && new Date(current.passwordLockedUntil) > now) {
		return { ok: false, error: lockedResponse(current.passwordLockedUntil) };
	}

	const valid = Boolean(current.passwordHash && providedPassword && await bcrypt.compare(providedPassword, current.passwordHash));
	if (valid) {
		if (Number(current.passwordAttempts || 0) > 0 || current.passwordLockedUntil) {
			await Transfer.updateOne({ _id: transfer._id }, { $set: { passwordAttempts: 0, passwordLockedUntil: null } });
		}
		return { ok: true };
	}

	const updated = await Transfer.findOneAndUpdate(
		{ _id: transfer._id },
		{ $inc: { passwordAttempts: 1 } },
		{ returnDocument: "after", projection: { passwordAttempts: 1 } },
	).lean();
	if (Number(updated?.passwordAttempts || 0) >= MAX_PASSWORD_ATTEMPTS) {
		const lockedUntil = new Date(now.getTime() + PASSWORD_LOCK_MS);
		await Transfer.updateOne({ _id: transfer._id }, { $set: { passwordLockedUntil: lockedUntil, passwordAttempts: 0 } });
		return { ok: false, error: lockedResponse(lockedUntil) };
	}
	const left = MAX_PASSWORD_ATTEMPTS - Number(updated?.passwordAttempts || 0);
	return {
		ok: false,
		error: { status: 401, body: buildErrorResponse(ERROR_CODES.INVALID_PASSWORD, `Wrong password. ${left} attempt${left === 1 ? "" : "s"} left.`) },
	};
}

async function getPasswordErrorResponse(req, transfer) {
	if (!transfer.passwordProtected) {
		return null;
	}

	if (isOwnerViaQuery(transfer, req)) {
		return null;
	}

	if (isBurnClaimOwner(transfer, req)) {
		return null;
	}

	if (isValidDownloadTicket(getProvidedTicket(req), transfer)) {
		return null;
	}

	const providedPassword = getProvidedPassword(req);
	if (!providedPassword) {
		return {
			status: 401,
			body: buildErrorResponse(ERROR_CODES.PASSWORD_REQUIRED),
		};
	}

	const result = await verifyTransferPassword(transfer, providedPassword);
	return result.ok ? null : result.error;
}

async function toReadable(body) {
	if (body && typeof body.pipe === "function") {
		return body;
	}

	if (body && typeof body.transformToWebStream === "function") {
		return Readable.fromWeb(body.transformToWebStream());
	}

	if (body && typeof body.transformToByteArray === "function") {
		const bytes = await body.transformToByteArray();
		return Readable.from(Buffer.from(bytes));
	}

	throw new Error("Unable to read object stream");
}

async function toBuffer(body) {
	if (Buffer.isBuffer(body)) {
		return body;
	}

	if (body && typeof body.transformToByteArray === "function") {
		const bytes = await body.transformToByteArray();
		return Buffer.from(bytes);
	}

	const stream = await toReadable(body);
	const chunks = [];
	for await (const chunk of stream) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}

	return Buffer.concat(chunks);
}

const PREVIEW_EXTENSION_MIME_MAP = {
	// Documents
	pdf: "application/pdf",
	ppt: "application/vnd.ms-powerpoint",
	pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	// Audio
	mp3: "audio/mpeg",
	wav: "audio/wav",
	m4a: "audio/mp4",
	aac: "audio/aac",
	ogg: "audio/ogg",
	opus: "audio/ogg",
	flac: "audio/flac",
	wma: "audio/x-ms-wma",
	aiff: "audio/aiff",
	aif: "audio/aiff",
	// Video
	mp4: "video/mp4",
	webm: "video/webm",
	mov: "video/quicktime",
	m4v: "video/mp4",
	mkv: "video/x-matroska",
	avi: "video/x-msvideo",
	ogv: "video/ogg",
	"3gp": "video/3gpp",
	"3g2": "video/3gpp2",
	mts: "video/mp2t",
	// Images
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	bmp: "image/bmp",
	svg: "image/svg+xml",
	avif: "image/avif",
	heic: "image/heic",
	heif: "image/heif",
	ico: "image/x-icon",
	tiff: "image/tiff",
	tif: "image/tiff",
	// Text / Code
	txt: "text/plain",
	md: "text/markdown",
	html: "text/html",
	htm: "text/html",
	css: "text/css",
	csv: "text/csv",
	js: "text/javascript",
	jsx: "text/javascript",
	ts: "text/plain",
	tsx: "text/plain",
	json: "application/json",
	xml: "text/xml",
	yaml: "text/plain",
	yml: "text/plain",
	sh: "text/plain",
	py: "text/plain",
	go: "text/plain",
	rs: "text/plain",
	java: "text/plain",
	cpp: "text/plain",
	c: "text/plain",
	h: "text/plain",
	rb: "text/plain",
	php: "text/plain",
	sql: "text/plain",
	log: "text/plain",
};

function isGenericBinaryMimeType(mimeType) {
	const normalized = String(mimeType || "")
		.trim()
		.toLowerCase()
		.split(";")[0]
		.trim();

	return !normalized
		|| normalized === "application/octet-stream"
		|| normalized === "binary/octet-stream";
}

function resolvePreviewContentType(file, r2ContentType) {
	if (!isGenericBinaryMimeType(r2ContentType)) {
		return String(r2ContentType).trim();
	}

	if (!isGenericBinaryMimeType(file?.mimeType)) {
		return String(file.mimeType).trim();
	}

	const originalName = String(file?.originalName || "").trim().toLowerCase();
	const extensionMatch = /\.([a-z0-9]+)$/.exec(originalName);
	if (extensionMatch) {
		const inferredType = PREVIEW_EXTENSION_MIME_MAP[extensionMatch[1]];
		if (inferredType) {
			return inferredType;
		}
	}

	return "application/octet-stream";
}

function getPreviewFrameAncestors(req) {
	if (String(process.env.CORS_ALLOW_ALL_ORIGINS || "").toLowerCase() === "true") {
		return "*";
	}

	const configuredRaw = `${String(process.env.FRONTEND_URL || "")},${String(process.env.CORS_EXTRA_ORIGINS || "")}`;
	const configured = configuredRaw
		.split(",")
		.map((origin) => String(origin || "").trim())
		.filter(Boolean)
		.map((origin) => (/^[a-z]+:\/\//i.test(origin) ? origin : `https://${origin}`))
		.map((origin) => origin.replace(/\/+$/, ""));

	const requestOrigin = String(req.get("origin") || "").trim().replace(/\/+$/, "");
	if (requestOrigin) {
		configured.push(requestOrigin);
	}

	configured.push("http://localhost:5173", "http://127.0.0.1:5173", "http://localhost:3000", "http://127.0.0.1:3000");

	const uniqueAncestors = Array.from(new Set(configured));
	if (uniqueAncestors.length === 0) {
		return "'self'";
	}

	return `"'self' ${uniqueAncestors.join(" ")}"`.replace(/^"|"$/g, "");
}

// Types a browser could execute or render as a document. They're previewed as
// plain text inside a sandbox, so an uploaded .html/.svg can never run script on
// this origin.
const ACTIVE_CONTENT_PATTERN = /^(text\/|application\/(json|xml|javascript|ecmascript|xhtml\+xml)|image\/svg\+xml)/;
const INLINE_SAFE_PATTERN = /^(image\/(png|jpe?g|gif|webp|avif|bmp|x-icon|heic|heif|tiff)|audio\/|video\/|application\/pdf)/;

function classifyPreview(contentType) {
	const normalized = String(contentType || "").toLowerCase().split(";")[0].trim();
	if (ACTIVE_CONTENT_PATTERN.test(normalized)) return { kind: "text", contentType: "text/plain; charset=utf-8" };
	if (INLINE_SAFE_PATTERN.test(normalized)) return { kind: "inline", contentType: normalized };
	return { kind: "attachment", contentType: "application/octet-stream" };
}

function applyPreviewEmbedHeaders(req, res, kind) {
	res.removeHeader("X-Frame-Options");
	const ancestors = `frame-ancestors ${getPreviewFrameAncestors(req)}`;
	// PDF viewers and media players break under a sandbox CSP; those types
	// can't run script, so they only get frame-ancestors.
	res.setHeader("Content-Security-Policy", kind === "inline" ? `${ancestors};` : `sandbox; default-src 'none'; ${ancestors};`);
	res.setHeader("X-Content-Type-Options", "nosniff");
	res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
	res.setHeader("Access-Control-Allow-Origin", "*");
	res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
	res.setHeader("Access-Control-Allow-Headers", "Range, x-transfer-password, x-download-ticket, x-claimant-token");
	res.setHeader("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges");
}

function isPowerPointFile(file) {
	const name = String(file?.originalName || "").toLowerCase();
	const mime = String(file?.mimeType || "").toLowerCase();
	return name.endsWith(".ppt") || name.endsWith(".pptx") || mime.includes("presentation");
}

function parseRangeHeader(rangeHeader, totalBytes) {
	const rawRange = typeof rangeHeader === "string" ? rangeHeader.trim() : "";
	if (!rawRange) {
		return { ok: true, value: null };
	}

	if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
		return { ok: false, error: "Range requests are not supported for this file" };
	}

	const match = /^bytes=(\d*)-(\d*)$/i.exec(rawRange);
	if (!match) {
		return { ok: false, error: "Invalid range format" };
	}

	const startRaw = match[1];
	const endRaw = match[2];

	let start;
	let end;

	if (!startRaw && !endRaw) {
		return { ok: false, error: "Invalid range bounds" };
	}

	if (!startRaw) {
		const suffixLength = Number(endRaw);
		if (!Number.isInteger(suffixLength) || suffixLength <= 0) {
			return { ok: false, error: "Invalid suffix range" };
		}

		const actualLength = Math.min(suffixLength, totalBytes);
		start = totalBytes - actualLength;
		end = totalBytes - 1;
	} else {
		start = Number(startRaw);
		end = endRaw ? Number(endRaw) : totalBytes - 1;

		if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < 0) {
			return { ok: false, error: "Range must contain non-negative integers" };
		}
	}

	if (start >= totalBytes || end < start) {
		return { ok: false, error: "Range is outside file bounds" };
	}

	const clampedEnd = Math.min(end, totalBytes - 1);
	const length = (clampedEnd - start) + 1;

	return {
		ok: true,
		value: {
			start,
			end: clampedEnd,
			length,
			r2Range: `bytes=${start}-${clampedEnd}`,
		},
	};
}

// Throttle progress events to prevent socket spam.
const DOWNLOAD_PROGRESS_EMIT_INTERVAL_MS = 100;

async function streamSingleFile(res, file, code) {
	const objectResponse = await getObjectFromR2(file.storedKey);

	const stream = await toReadable(objectResponse.Body);
	const downloadName = sanitizeFilename(file.originalName || "download");
	const totalBytes = Number(objectResponse.ContentLength || file.size || 0);
	let processedBytes = 0;
	let lastEmitAt = 0;
	let lastEmittedPercent = -1;
	let streamStartTime = Date.now();
	let lastSpeedCalcAt = streamStartTime;
	let lastSpeedCalcBytes = 0;

	res.setHeader("x-no-compression", "true"); // Prevent CPU overhead on heavy binaries
	try {
		res.setHeader("Content-Type", file.mimeType || "application/octet-stream");
		res.setHeader("Content-Disposition", contentDisposition("attachment", downloadName));
	} catch (headerError) {
		stream.destroy();
		throw headerError;
	}

	if (objectResponse.ContentLength != null) {
		res.setHeader("Content-Length", objectResponse.ContentLength);
	}

	stream.on("data", (chunk) => {
		if (totalBytes <= 0) {
			return;
		}

		processedBytes += chunk.length;
		const percent = Math.min(100, Math.round((processedBytes / totalBytes) * 100));
		const now = Date.now();
		
		// Calculate real-time speed (bytes per second)
		let speed = 0;
		const speedDt = (now - lastSpeedCalcAt) / 1000;
		if (speedDt >= 0.5) { // Calculate speed every 500ms
			const bytesDiff = processedBytes - lastSpeedCalcBytes;
			speed = Math.round(bytesDiff / speedDt);
			lastSpeedCalcAt = now;
			lastSpeedCalcBytes = processedBytes;
		}
		
		if (
			percent !== lastEmittedPercent
			&& (now - lastEmitAt >= DOWNLOAD_PROGRESS_EMIT_INTERVAL_MS || percent === 100)
		) {
			lastEmitAt = now;
			lastEmittedPercent = percent;
			emitToRoom(code, "download-progress", { 
				percent,
				speed,
				loaded: processedBytes,
				total: totalBytes
			});
		}
	});

	// Cleanup upstream R2 stream on client disconnect.
	const onClientClose = () => {
		try { stream.destroy(); } catch { /* already destroyed */ }
	};
	res.on("close", onClientClose);

	try {
		await new Promise((resolve, reject) => {
			stream.on("error", reject);
			res.on("finish", resolve);
			res.on("error", reject);
			stream.pipe(res);
		});
	} finally {
		res.removeListener("close", onClientClose);
	}

	return processedBytes || totalBytes;
}

async function streamZip(res, code, files) {
	const totalBytes = files.reduce((sum, file) => sum + Number(file.size || 0), 0);
	let processedBytes = 0;
	let lastEmitAt = 0;
	let lastEmittedPercent = -1;
	let streamStartTime = Date.now();
	let lastSpeedCalcAt = streamStartTime;
	let lastSpeedCalcBytes = 0;

	res.setHeader("x-no-compression", "true"); // Prevent compression overhead.

	await streamZipFromR2({
		code,
		files,
		res,
		onChunk: (chunkLength) => {
			if (totalBytes <= 0) {
				return;
			}

			processedBytes += chunkLength;
			const percent = Math.min(100, Math.round((processedBytes / totalBytes) * 100));
			const now = Date.now();
			
			// Calculate real-time speed (bytes per second)
			let speed = 0;
			const speedDt = (now - lastSpeedCalcAt) / 1000;
			if (speedDt >= 0.5) { // Calculate speed every 500ms
				const bytesDiff = processedBytes - lastSpeedCalcBytes;
				speed = Math.round(bytesDiff / speedDt);
				lastSpeedCalcAt = now;
				lastSpeedCalcBytes = processedBytes;
			}
			
			if (
				percent !== lastEmittedPercent
				&& (now - lastEmitAt >= DOWNLOAD_PROGRESS_EMIT_INTERVAL_MS || percent === 100)
			) {
				lastEmitAt = now;
				lastEmittedPercent = percent;
				emitToRoom(code, "download-progress", { 
					percent,
					speed,
					loaded: processedBytes,
					total: totalBytes
				});
			}
		},
	});

	return totalBytes;
}

async function claimBurnDownload(transfer, req) {
	const requesterFingerprint = getRequestFingerprint(req);
	const providedToken = asToken(req.get("x-claimant-token") || req.query?.claimantToken || "");
	const now = new Date();

	if (!providedToken) {
		logEvent("Burn claim denied: no claimant token", `CODE: ${transfer.code}`);
		return { transfer: null, claimedNow: false };
	}

	if ((transfer.claimantToken && transfer.claimantToken === providedToken) || 
		(!transfer.claimantToken && transfer.burnClaimOwner === requesterFingerprint)) {
		const ownedTransfer = await Transfer.findOneAndUpdate(
			{
				_id: transfer._id,
				isDeleted: false,
				burnAfterDownload: true,
			},
			{ $set: { burnLastActiveAt: now } },
			{ returnDocument: 'after' },
		).lean();

		logEvent("Burn download requested by existing claim owner", `CODE: ${transfer.code}`);
		return { transfer: ownedTransfer, claimedNow: false };
	}

	if (transfer.claimantToken || transfer.burnClaimOwner) {
		logEvent("Burn claim request denied: already claimed by another owner", `CODE: ${transfer.code}`);
		return { transfer: null, claimedNow: false };
	}

	const claimedTransfer = await Transfer.findOneAndUpdate(
		{
			_id: transfer._id,
			isDeleted: false,
			burnAfterDownload: true,
			$or: [
				{ claimantToken: { $exists: false } },
				{ claimantToken: null },
				{ claimantToken: "" },
			],
		},
		{
			$set: {
				claimantToken: providedToken,
				burnClaimOwner: requesterFingerprint,
				burnClaimedAt: now,
				burnLastActiveAt: now,
			},
		},
		{ returnDocument: 'after' },
	).lean();

	if (claimedTransfer) {
		return { transfer: claimedTransfer, claimedNow: true };
	}

	const ownerTransfer = await Transfer.findOneAndUpdate(
		{
			_id: transfer._id,
			isDeleted: false,
			burnAfterDownload: true,
			claimantToken: providedToken,
		},
		{ $set: { burnLastActiveAt: now } },
		{ returnDocument: 'after' },
	).lean();

	return { transfer: ownerTransfer, claimedNow: false };
}

async function finalizeDownload(transfer, {
	isBurnFlow,
	claimedNow,
	downloadDuration,
	downloadSpeed,
	receiverDevice,
	receiverIp,
	sessionId,
}) {
	const { logEvent: log, logError } = require("../utils/logger");
	
	try {
		log("FINALIZE_DOWNLOAD_START", `CODE: ${transfer.code}`, `BURN_FLOW: ${isBurnFlow}`, `SESSION: ${sessionId || "none"}`);
		
		const alreadyCounted = Boolean(sessionId && Array.isArray(transfer.downloadSessions) && transfer.downloadSessions.includes(sessionId));
		const incUpdate = alreadyCounted ? {} : { downloadCount: 1 };
		const sessionUpdate = (sessionId && !alreadyCounted) ? { $addToSet: { downloadSessions: sessionId } } : {};

		let updateResult;
		if (isBurnFlow) {
			updateResult = await Transfer.updateOne(
				{ _id: transfer._id },
				{
					...(Object.keys(incUpdate).length > 0 ? { $inc: incUpdate } : {}),
					$set: {
						downloadDuration,
						downloadSpeed,
						burnLastActiveAt: new Date(),
					},
					...sessionUpdate,
					$push: {
						activity: claimedNow
							? {
								$each: [
									{
										event: "burn_claimed",
										device: receiverDevice,
										ip: receiverIp,
										timestamp: new Date(),
									},
									{
										event: "downloaded",
										device: receiverDevice,
										ip: receiverIp,
										timestamp: new Date(),
									},
								],
								$slice: -200,
							}
							: {
								$each: [{
									event: "downloaded",
									device: receiverDevice,
									ip: receiverIp,
									timestamp: new Date(),
								}],
								$slice: -200,
							},
					},
				},
			);
		} else {
			updateResult = await Transfer.updateOne(
				{ _id: transfer._id },
				{
					...(Object.keys(incUpdate).length > 0 ? { $inc: incUpdate } : {}),
					$set: {
						downloadDuration,
						downloadSpeed,
					},
					...sessionUpdate,
					$push: {
						activity: {
							$each: [{
								event: "downloaded",
								device: receiverDevice,
								ip: receiverIp,
								timestamp: new Date(),
							}],
							$slice: -200,
						},
					},
				},
			);
		}

		log("FINALIZE_DOWNLOAD_UPDATE_RESULT", `CODE: ${transfer.code}`, `MATCHED: ${updateResult.matchedCount}`, `MODIFIED: ${updateResult.modifiedCount}`);

		const updatedTransfer = await Transfer.findOne({ _id: transfer._id })
			.select("downloadCount viewCount")
			.lean();

		if (updatedTransfer) {
			log("FINALIZE_DOWNLOAD_COUNTS", `CODE: ${transfer.code}`, `DOWNLOAD_COUNT: ${updatedTransfer.downloadCount}`, `VIEW_COUNT: ${updatedTransfer.viewCount}`);
			emitToRoom(transfer.code, "stats-updated", {
				code: transfer.code,
				viewCount: Number(updatedTransfer.viewCount || 0),
				downloadCount: Number(updatedTransfer.downloadCount || 0),
			});
		} else {
			logError("FINALIZE_DOWNLOAD_NOT_FOUND", `Transfer not found after update: ${transfer.code}`);
		}
	} catch (error) {
		logError("DOWNLOAD_INCREMENT_FAILED", error, `CODE: ${transfer.code}`);
		throw error;
	}
}

// Everyone else watching the code sees the "already claimed" wall. The claimant's
// own socket is skipped, and the token is only sent hashed (new clients compare
// hashes; the raw token never leaves the server).
function announceBurnClaim(code, transfer) {
	emitToRoomExcept(code, transfer.claimantSocketId, "transfer-claimed", {
		code,
		status: "CLAIMED",
		claimantTokenHash: hashToken(transfer.claimantToken),
	});
}

function buildTransferReceipt({
	code,
	fileName,
	fileSizeBytes,
	sender,
	receiver,
	downloadDuration,
	downloadSpeed,
}) {
	const durationSeconds = Math.max(downloadDuration / 1000, 0);

	return {
		transferId: code,
		fileName,
		fileSize: formatBytes(fileSizeBytes),
		sender,
		receiver,
		duration: `${durationSeconds.toFixed(1)}s`,
		speed: `${formatBytes(downloadSpeed)}/s`,
		timestamp: new Date().toISOString(),
	};
}

router.get("/:code", rateLimitCodeLookup, rateLimitDownload, validateCode, async (req, res, next) => {
	try {
		const { code } = req.params;
		let transfer = await findTransferByCode(code);
		const receiverDevice = getDeviceName(req.get("user-agent") || "");
		const receiverIp = getClientIp(req);

		const unavailableResponse = sendUnavailableTransferResponse(req, res, transfer);
		if (unavailableResponse) {
			return unavailableResponse;
		}

		const passwordError = await getPasswordErrorResponse(req, transfer);
		if (passwordError) {
			return res.status(passwordError.status).json(passwordError.body);
		}

		const isSenderRequest = validateOwnershipToken(transfer, req);
		if (!isSenderRequest) {
			emitToRoom(code, "download-started", { receiverDevice });
			logEvent("Download started", `CODE: ${code}`, `DEVICE: ${receiverDevice}`);
		}

		let isBurnFlow = false;
		let claimedNow = false;
		if (transfer.burnAfterDownload && !isSenderRequest) {
			const burnClaim = await claimBurnDownload(transfer, req);
			if (!burnClaim?.transfer) {
				return res.status(410).json(buildErrorResponse(ERROR_CODES.ALREADY_DOWNLOADED));
			}
			transfer = burnClaim.transfer;
			claimedNow = Boolean(burnClaim.claimedNow);
			isBurnFlow = true;
			if (claimedNow) {
				logEvent("Burn session claimed", `CODE: ${code}`);
				announceBurnClaim(code, transfer);
			}
		}

		if (!transfer.files || transfer.files.length === 0) {
			return res.status(404).json(buildErrorResponse(ERROR_CODES.TRANSFER_NOT_FOUND));
		}

		const streamStart = Date.now();
		let streamedBytes = 0;
		let receiptFileName = `swiftshare-${code}.zip`;

		if (transfer.files.length === 1) {
			receiptFileName = transfer.files[0].originalName || receiptFileName;
			streamedBytes = await streamSingleFile(res, {
				...transfer.files[0],
			}, code);
		} else {
			streamedBytes = await streamZip(res, transfer.code, transfer.files);
		}

		const downloadDuration = Math.max(Date.now() - streamStart, 1);
		const downloadSpeed = Math.round(streamedBytes / (downloadDuration / 1000));

		const downloadSessionId = sanitizeString(String(req.query?.downloadSessionId || req.query?.sessionId || req.get("x-download-session") || "").trim(), 64);

		if (!isSenderRequest) {
			await finalizeDownload(transfer, {
				isBurnFlow,
				claimedNow,
				downloadDuration,
				downloadSpeed,
				receiverDevice,
				receiverIp,
				sessionId: downloadSessionId,
			});
			recordDownload(Number(streamedBytes || 0));

			const receipt = buildTransferReceipt({
				code,
				fileName: receiptFileName,
				fileSizeBytes: streamedBytes,
				sender: transfer.senderDeviceName || "Unknown Device",
				receiver: receiverDevice,
				downloadDuration,
				downloadSpeed,
			});

			emitToRoom(code, "download-complete", { receiverDevice });
			emitToRoom(code, "transfer-receipt", receipt);
			emitToRoom(code, "activity-updated");
			logEvent("Download completed", `CODE: ${code}`, `DEVICE: ${receiverDevice}`);
		} else {
			logEvent("Download completed (sender preview)", `CODE: ${code}`, `DEVICE: ${receiverDevice}`, `DOWNLOAD_COUNT_NOT_INCREMENTED: true`);
		}
		return null;
	} catch (error) {
		if (res.headersSent) {
			logError("Download post-stream error", error, `CODE: ${req.params?.code || ""}`);
			return null;
		}
		return next(error);
	}
});

router.get("/:code/single/:index", rateLimitCodeLookup, rateLimitDownload, validateCode, async (req, res, next) => {
	try {
		const { code, index } = req.params;
		let transfer = await findTransferByCode(code);
		const receiverDevice = getDeviceName(req.get("user-agent") || "");
		const receiverIp = getClientIp(req);

		const unavailableResponse = sendUnavailableTransferResponse(req, res, transfer);
		if (unavailableResponse) {
			return unavailableResponse;
		}

		const passwordError = await getPasswordErrorResponse(req, transfer);
		if (passwordError) {
			return res.status(passwordError.status).json(passwordError.body);
		}

		const isSenderRequest = validateOwnershipToken(transfer, req);

		if (!isSenderRequest) {
			emitToRoom(code, "download-started", { receiverDevice });
		}

		let isBurnFlow = false;
		let claimedNow = false;
		if (transfer.burnAfterDownload && !isSenderRequest) {
			const burnClaim = await claimBurnDownload(transfer, req);
			if (!burnClaim?.transfer) {
				return res.status(410).json(buildErrorResponse(ERROR_CODES.ALREADY_DOWNLOADED));
			}
			transfer = burnClaim.transfer;
			claimedNow = Boolean(burnClaim.claimedNow);
			isBurnFlow = true;

			if (claimedNow) {
				logEvent("Burn session claimed", `CODE: ${code}`);
				announceBurnClaim(code, transfer);
			}
		}

		const fileIndex = Number(index);
		if (!Number.isInteger(fileIndex) || fileIndex < 0 || fileIndex >= transfer.files.length) {
			return res.status(404).json(buildErrorResponse(ERROR_CODES.TRANSFER_NOT_FOUND));
		}

		const selectedFile = transfer.files[fileIndex];
		const streamStart = Date.now();
		const streamedBytes = await streamSingleFile(res, {
			...transfer.files[fileIndex],
		}, code);
		const downloadDuration = Math.max(Date.now() - streamStart, 1);
		const downloadSpeed = Math.round(streamedBytes / (downloadDuration / 1000));

		const downloadSessionId = sanitizeString(String(req.query?.downloadSessionId || req.query?.sessionId || req.get("x-download-session") || "").trim(), 64);

		if (!isSenderRequest) {
			await finalizeDownload(transfer, {
				isBurnFlow,
				claimedNow,
				downloadDuration,
				downloadSpeed,
				receiverDevice,
				receiverIp,
				sessionId: downloadSessionId,
			});
			recordDownload(Number(streamedBytes || 0));

			const receipt = buildTransferReceipt({
				code,
				fileName: selectedFile.originalName || "download",
				fileSizeBytes: streamedBytes,
				sender: transfer.senderDeviceName || "Unknown Device",
				receiver: receiverDevice,
				downloadDuration,
				downloadSpeed,
			});

			emitToRoom(code, "download-complete", { receiverDevice });
			emitToRoom(code, "transfer-receipt", receipt);
			emitToRoom(code, "activity-updated");
			logEvent("Download completed", `CODE: ${code}`, `DEVICE: ${receiverDevice}`, "MODE: single");
		} else {
			logEvent("Download completed (sender preview)", `CODE: ${code}`, `DEVICE: ${receiverDevice}`, `MODE: single`, `DOWNLOAD_COUNT_NOT_INCREMENTED: true`);
		}
		return null;
	} catch (error) {
		if (res.headersSent) {
			logError("Single download post-stream error", error, `CODE: ${req.params?.code || ""}`);
			return null;
		}
		return next(error);
	}
});

// Handle CORS preflight for media players to avoid DB queries.
router.options("/:code/preview/:index", (req, res) => {
	res.setHeader("Access-Control-Allow-Origin", "*");
	res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
	res.setHeader("Access-Control-Allow-Headers", "Range, x-transfer-password, x-download-ticket, x-claimant-token, Content-Type");
	res.setHeader("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges");
	res.setHeader("Access-Control-Max-Age", "86400");
	res.sendStatus(204);
});

// HEAD handler for media preview.
// Opening a burn transfer's preview is its one-time access: it claims the
// transfer for this receiver, exactly like a download would.
async function claimBurnForPreview(req, res, transfer) {
	if (!transfer.burnAfterDownload || isOwnerViaQuery(transfer, req)) return transfer;
	const burnClaim = await claimBurnDownload(transfer, req);
	if (!burnClaim?.transfer) {
		res.status(410).json(buildErrorResponse(ERROR_CODES.ALREADY_DOWNLOADED));
		return null;
	}
	if (burnClaim.claimedNow) announceBurnClaim(transfer.code, burnClaim.transfer);
	return burnClaim.transfer;
}

router.head("/:code/preview/:index", rateLimitPreview, validateCode, async (req, res, next) => {
	try {
		const { code, index } = req.params;
		const transfer = await findTransferByCode(code);

		const unavailableResponse = sendUnavailableTransferResponse(req, res, transfer);
		if (unavailableResponse) {
			return unavailableResponse;
		}

		const passwordError = await getPasswordErrorResponse(req, transfer);
		if (passwordError) {
			return res.status(passwordError.status).json(passwordError.body);
		}

		const fileIndex = Number(index);
		if (!Number.isInteger(fileIndex) || fileIndex < 0 || fileIndex >= transfer.files.length) {
			return res.status(404).json(buildErrorResponse(ERROR_CODES.TRANSFER_NOT_FOUND));
		}

		const file = transfer.files[fileIndex];
		const objectHead = await getObjectHeadFromR2(file.storedKey);
		const totalBytes = Number(objectHead.ContentLength || file.size || 0);
		const preview = classifyPreview(resolvePreviewContentType(file, objectHead.ContentType));
		const contentType = preview.contentType;
		const isMediaContentType = /^(audio|video)\//.test(contentType);
		const dispositionType = isPowerPointFile(file) || preview.kind === "attachment" ? "attachment" : "inline";

		applyPreviewEmbedHeaders(req, res, preview.kind);
		res.setHeader("Content-Type", contentType);
		res.setHeader("Content-Disposition", contentDisposition(dispositionType, sanitizeFilename(file.originalName || "preview")));
		res.setHeader("Accept-Ranges", "bytes");
		res.setHeader("Vary", "Range");
		res.setHeader("Content-Length", String(totalBytes));

		res.setHeader("Cache-Control", "private, no-store");
		if (isMediaContentType) {
			res.removeHeader("Content-Encoding");
			res.setHeader("Timing-Allow-Origin", "*");
		}

		res.status(200).end();
		return null;
	} catch (error) {
		logError("Preview HEAD error", error.message, `CODE: ${req.params?.code || ""}`, `FILE: ${req.params?.index || ""}`);
		return next(error);
	}
});

router.get("/:code/preview/:index", rateLimitPreview, validateCode, async (req, res, next) => {
	try {
		const { code, index } = req.params;
		let transfer = await findTransferByCode(code);

		const unavailableResponse = sendUnavailableTransferResponse(req, res, transfer);
		if (unavailableResponse) {
			return unavailableResponse;
		}

		const passwordError = await getPasswordErrorResponse(req, transfer);
		if (passwordError) {
			return res.status(passwordError.status).json(passwordError.body);
		}

		transfer = await claimBurnForPreview(req, res, transfer);
		if (!transfer) return null;

		const fileIndex = Number(index);
		if (!Number.isInteger(fileIndex) || fileIndex < 0 || fileIndex >= transfer.files.length) {
			logWarn("Invalid file index for preview", `CODE: ${code}`, `INDEX: ${fileIndex}`, `MAX: ${transfer.files?.length || 0}`);
			return res.status(404).json(buildErrorResponse(ERROR_CODES.TRANSFER_NOT_FOUND));
		}

		const file = transfer.files[fileIndex];
		const objectHead = await getObjectHeadFromR2(file.storedKey);
		const totalBytes = Number(objectHead.ContentLength || file.size || 0);

		const parsedRange = parseRangeHeader(req.headers.range, totalBytes);

		if (!parsedRange.ok) {
			if (totalBytes > 0) {
				res.setHeader("Content-Range", `bytes */${totalBytes}`);
			}
			logError("Range parse failed", parsedRange.error, `CODE: ${code}`, `FILE: ${fileIndex}`);
			return res
				.status(416)
				.json(buildErrorResponse(ERROR_CODES.SERVER_ERROR, parsedRange.error));
		}

		const objectResponse = await getObjectFromR2(
			file.storedKey,
			parsedRange.value ? { range: parsedRange.value.r2Range } : {},
		);
		const stream = await toReadable(objectResponse.Body);

		const preview = classifyPreview(resolvePreviewContentType(file, objectResponse.ContentType));
		const contentType = preview.contentType;
		const isMediaContentType = /^(audio|video)\//.test(contentType);
		const dispositionType = isPowerPointFile(file) || preview.kind === "attachment" ? "attachment" : "inline";

		try {
			applyPreviewEmbedHeaders(req, res, preview.kind);
			res.setHeader("Content-Type", contentType);
			res.setHeader("Content-Disposition", contentDisposition(dispositionType, sanitizeFilename(file.originalName || "preview")));
		} catch (headerError) {
			stream.destroy();
			throw headerError;
		}
		res.setHeader("Accept-Ranges", "bytes");
		res.setHeader("Vary", "Range");
		// Previews can be password-protected or one-time: never let a shared cache keep them.
		res.setHeader("Cache-Control", "private, no-store");
		if (isMediaContentType) {
			res.removeHeader("Content-Encoding");
			res.setHeader("Content-Encoding", "identity");
			res.setHeader("Timing-Allow-Origin", "*");
		}

		if (parsedRange.value) {
			res.status(206);
			res.setHeader("Content-Range", `bytes ${parsedRange.value.start}-${parsedRange.value.end}/${totalBytes}`);
			res.setHeader("Content-Length", String(parsedRange.value.length));
		} else {
			const fullLength = Number(objectResponse.ContentLength || totalBytes || 0);
			if (fullLength > 0) {
				res.setHeader("Content-Length", String(fullLength));
			}
		}

		const onPreviewClose = () => {
			try { stream.destroy(); } catch { /* already destroyed */ }
		};
		res.on("close", onPreviewClose);

		try {
			await new Promise((resolve, reject) => {
				stream.on("error", (err) => {
					logError("Preview stream read error", err.message, `CODE: ${code}`, `FILE: ${fileIndex}`, `MIME: ${contentType}`);
					reject(err);
				});
				res.on("finish", resolve);
				res.on("error", (err) => {
					logError("Preview response stream error", err.message, `CODE: ${code}`, `FILE: ${fileIndex}`, `MIME: ${contentType}`);
					reject(err);
				});
				stream.pipe(res);
			});
		} finally {
			res.removeListener("close", onPreviewClose);
		}

		return null;
	} catch (error) {
		if (res.headersSent) {
			logError("Preview stream error after headers sent", error.message, `CODE: ${req.params?.code || ""}`, `FILE: ${req.params?.index || ""}`);
			return null;
		}
		logError("Preview stream initialization error", error.message, `CODE: ${req.params?.code || ""}`, `FILE: ${req.params?.index || ""}`);
		return next(error);
	}
});

module.exports = router;
module.exports.verifyTransferPassword = verifyTransferPassword;
module.exports.getPasswordErrorResponse = getPasswordErrorResponse;
module.exports.getProvidedTicket = getProvidedTicket;
module.exports.claimBurnDownload = claimBurnDownload;
module.exports.announceBurnClaim = announceBurnClaim;

module.exports.classifyPreview = classifyPreview;
