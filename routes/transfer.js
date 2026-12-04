const express = require("express");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");

const Transfer = require("../models/Transfer");
const { schemas, validateBody } = require("../utils/schemas");
const { deleteFilesFromR2 } = require("../services/fileManager");
const {
	emitToRoom,
	clearTransferCountdown,
	scheduleTransferCountdown,
} = require("../config/socket");
const { validateCode } = require("../middleware/validateCode");
const { rateLimitPassword, rateLimitLookup } = require("../middleware/rateLimiter");
const { verifyTransferPassword } = require("./download");
const { issueDownloadTicket, DOWNLOAD_TICKET_TTL_MS } = require("../utils/signedToken");
const { sanitizeRequestBody, isValidPassword } = require("../middleware/inputValidator");
const { ERROR_CODES, buildErrorResponse } = require("../utils/constants");
const { logEvent, logError } = require("../utils/logger");
const {
	getClientIp,
	getDeviceName,
	isTransferExpired,
	getTransferStatus,
	getRequestFingerprint,
	isBurnClaimOwner,
	validateOwnershipToken,
} = require("../utils/helpers");

const router = express.Router();

// Transfer state is mutable — never let browsers or CDNs cache these responses
router.use((req, res, next) => {
	res.setHeader('Cache-Control', 'no-store');
	next();
});

const MINUTE_MS = 60 * 1000;
const STATUS_CACHE_TTL_MS = 1200;
const ACTIVITY_CACHE_TTL_MS = 1200;
const statusCache = new Map();
const activityCache = new Map();

// Periodic cleanup of expired cache entries — prevents unbounded Map growth
// under high traffic with many unique transfer codes.
setInterval(() => {
	const now = Date.now();
	for (const [key, entry] of statusCache) {
		if (entry.expiresAt <= now) statusCache.delete(key);
	}
	for (const [key, entry] of activityCache) {
		if (entry.expiresAt <= now) activityCache.delete(key);
	}
}, 60_000).unref(); // Run every minute, don't block process exit

function getCachedPayload(cache, code) {
	const entry = cache.get(code);
	if (!entry) {
		return null;
	}

	if (entry.expiresAt <= Date.now()) {
		cache.delete(code);
		return null;
	}

	return entry.payload;
}

function setCachedPayload(cache, code, payload, ttlMs) {
	cache.set(code, {
		payload,
		expiresAt: Date.now() + ttlMs,
	});
}

function invalidateTransferCache(code) {
	statusCache.delete(code);
	activityCache.delete(code);
}

// Codes are recycled after a transfer ends, so a bare findOne({ code }) could
// return an old, deleted transfer. Prefer the live one, else the newest.
async function findCurrentTransfer(code, projection) {
	const active = await Transfer.findOne({ code, isDeleted: false }, projection).lean();
	if (active) return active;
	return Transfer.findOne({ code }, projection).sort({ createdAt: -1 }).lean();
}

function maskIp(ip) {
	const value = String(ip || "");
	if (value.includes(".")) return value.split(".").slice(0, 2).join(".") + ".x.x";
	if (value.includes(":")) return value.split(":").slice(0, 2).join(":") + ":…";
	return "";
}

function extractPasswordFromRequest(req) {
	const value = req.body?.password;
	if (typeof value !== "string") {
		return "";
	}

	return value;
}

function getDefaultSessionExpiryMinutes() {
	const configuredMinutes = Number(process.env.SESSION_EXPIRY_MINUTES);
	return Number.isFinite(configuredMinutes) && configuredMinutes > 0
		? Math.floor(configuredMinutes)
		: 10;
}

function inferOriginalSessionMinutes(transfer) {
	// Always extend by exactly 10 minutes regardless of original expiry time
	return 10;
}

router.post("/:code/verify-password", rateLimitPassword, validateCode, validateBody(schemas.verifyPassword), sanitizeRequestBody, async (req, res, next) => {
	try {
		const { code } = req.params;
		const transfer = await findCurrentTransfer(code, { _id: 1, code: 1, isDeleted: 1, expiresAt: 1, passwordProtected: 1, passwordHash: 1, passwordAttempts: 1 });

		if (!transfer) {
			return res.status(404).json(buildErrorResponse(ERROR_CODES.CODE_NOT_FOUND));
		}

		if (transfer.isDeleted) {
			return res.status(410).json(buildErrorResponse(ERROR_CODES.ALREADY_DOWNLOADED));
		}

		if (isTransferExpired(transfer)) {
			return res.status(410).json(buildErrorResponse(ERROR_CODES.TRANSFER_EXPIRED));
		}

		if (!transfer.passwordProtected) {
			return res.status(200).json({ success: true, data: { verified: true } });
		}

		const password = extractPasswordFromRequest(req);
		if (!password) {
			return res.status(400).json(buildErrorResponse(ERROR_CODES.PASSWORD_REQUIRED));
		}
		
		// Validate password format
		if (!isValidPassword(password)) {
			return res.status(400).json(buildErrorResponse(ERROR_CODES.INVALID_REQUEST, "Invalid password format"));
		}

		const result = await verifyTransferPassword(transfer, password);
		if (!result.ok) {
			return res.status(result.error.status).json(result.error.body);
		}

		// The ticket replaces the password in later download/preview URLs.
		return res.status(200).json({
			success: true,
			data: { verified: true, ticket: issueDownloadTicket(transfer), ticketExpiresInMs: DOWNLOAD_TICKET_TTL_MS },
		});
	} catch (error) {
		return next(error);
	}
});

router.get("/:code/activity", rateLimitLookup, validateCode, async (req, res, next) => {
	try {
		const { code } = req.params;
		let payload = getCachedPayload(activityCache, code);
		let transfer = null;
		if (!payload) {
			transfer = await findCurrentTransfer(code, { code: 1, activity: 1, ownershipToken: 1 });
			if (!transfer) {
				return res.status(404).json(buildErrorResponse(ERROR_CODES.TRANSFER_NOT_FOUND));
			}
			payload = {
				code: transfer.code,
				activity: Array.isArray(transfer.activity) ? transfer.activity : [],
				ownershipToken: transfer.ownershipToken || "",
			};
			setCachedPayload(activityCache, code, payload, ACTIVITY_CACHE_TTL_MS);
		}

		// IP addresses are shown only to the sender (who holds the ownership token).
		const isOwner = validateOwnershipToken({ ownershipToken: payload.ownershipToken }, req);
		return res.status(200).json({
			code: payload.code,
			activity: payload.activity.map((entry) => ({ ...entry, ip: isOwner ? entry.ip : maskIp(entry.ip) })),
		});
	} catch (error) {
		return next(error);
	}
});

router.get("/:code/status", rateLimitLookup, validateCode, async (req, res, next) => {
	try {
		const { code } = req.params;
		const cached = getCachedPayload(statusCache, code);
		if (cached) {
			return res.status(200).json(cached);
		}

		const transfer = await findCurrentTransfer(code, { code: 1, isDeleted: 1, cancelledAt: 1, burnAfterDownload: 1, claimantToken: 1, burnClaimOwner: 1, expiresAt: 1, downloadCount: 1, viewCount: 1 });

		if (!transfer) {
			return res.status(404).json(buildErrorResponse(ERROR_CODES.TRANSFER_NOT_FOUND));
		}

		const secondsRemaining = transfer.expiresAt
			? Math.max(0, Math.ceil((new Date(transfer.expiresAt).getTime() - Date.now()) / 1000))
			: 0;

		const payload = {
			code: transfer.code,
			status: getTransferStatus(transfer),
			downloadCount: Number(transfer.downloadCount || 0),
			viewCount: Number(transfer.viewCount || 0),
			expiresAt: transfer.expiresAt,
			secondsRemaining,
			serverTime: Date.now(), // Add server time for sync
		};

		setCachedPayload(statusCache, code, payload, STATUS_CACHE_TTL_MS);
		return res.status(200).json(payload);
	} catch (error) {
		return next(error);
	}
});

router.get("/:code/verify-ownership", validateCode, async (req, res, next) => {
	try {
		const { code } = req.params;
		const providedToken = req.headers['x-ownership-token'] || req.body?.ownershipToken || '';
		const transfer = await findCurrentTransfer(code, { _id: 1, code: 1, ownershipToken: 1 });

		if (!transfer) {
			return res.status(404).json(buildErrorResponse(ERROR_CODES.TRANSFER_NOT_FOUND));
		}

		if (validateOwnershipToken(transfer, req)) {
			return res.status(200).json({ authorized: true });
		}

		return res.status(403).json(buildErrorResponse(ERROR_CODES.UNAUTHORIZED, "Invalid ownership token"));
	} catch (error) {
		logError("VERIFY_OWNERSHIP_ERROR", error, `CODE: ${req.params?.code || ""}`);
		return next(error);
	}
});

router.post("/:code/extend", validateCode, async (req, res, next) => {
	try {
		const { code } = req.params;
		const { minutes } = req.body; // Get minutes from request body
		const transfer = await findCurrentTransfer(code, { _id: 1, code: 1, isDeleted: 1, expiresAt: 1, extendedOnce: 1, ownershipToken: 1 });

		if (!transfer) {
			return res.status(410).json(buildErrorResponse(ERROR_CODES.ALREADY_DOWNLOADED));
		}

		if (isTransferExpired(transfer)) {
			return res.status(410).json(buildErrorResponse(ERROR_CODES.TRANSFER_EXPIRED));
		}

		if (transfer.extendedOnce) {
			return res.status(409).json(buildErrorResponse(ERROR_CODES.SERVER_ERROR, "Transfer can only be extended once"));
		}

		if (!validateOwnershipToken(transfer, req)) {
			return res.status(403).json(buildErrorResponse(ERROR_CODES.INVALID_REQUEST, 'Ownership token required to extend this transfer'));
		}

		// Allow 10, 30, or 60 minute extensions
		const validMinutes = [10, 30, 60];
		const extensionMinutes = validMinutes.includes(Number(minutes)) ? Number(minutes) : 10;
		
		const currentExpiryMs = transfer.expiresAt ? new Date(transfer.expiresAt).getTime() : Date.now();
		const baseExpiryMs = Number.isFinite(currentExpiryMs)
			? Math.max(Date.now(), currentExpiryMs)
			: Date.now();
		const expiresAt = new Date(baseExpiryMs + extensionMinutes * MINUTE_MS);

		// Clear old countdown BEFORE saving to prevent race condition
		clearTransferCountdown(code);

		// Atomic extend with extendedOnce guard — two concurrent extend requests cannot
		// both succeed, even on the same Mongo replica.
		const extendResult = await Transfer.updateOne(
			{ _id: transfer._id, extendedOnce: false, isDeleted: false },
			{
				$set: { expiresAt, extendedOnce: true },
				$push: {
					activity: {
						$each: [{
							event: "extended",
							device: getDeviceName(req.get("user-agent") || ""),
							ip: getClientIp(req),
							timestamp: new Date(),
						}],
						$slice: -200,
					},
				},
			},
		);
		
		if (extendResult.modifiedCount === 0) {
			// Lost the race — restore countdown using prior expiry to avoid leaving the
			// transfer without a timer.
			scheduleTransferCountdown(code, transfer.expiresAt);
			return res.status(409).json(buildErrorResponse(ERROR_CODES.SERVER_ERROR, "Transfer can only be extended once"));
		}
		
		invalidateTransferCache(code);

		// Schedule new countdown AFTER save
		scheduleTransferCountdown(code, expiresAt);
		
		// Verify the save by reading back from DB
		const updatedTransfer = await Transfer.findOne({ _id: transfer._id }, { expiresAt: 1, extendedOnce: 1 }).lean();
		const finalExpiresAt = updatedTransfer ? updatedTransfer.expiresAt : expiresAt;

		emitToRoom(code, "transfer-extended", { 
			code, 
			expiresAt: finalExpiresAt, 
			extensionMinutes,
			serverTime: Date.now() // Add server timestamp for sync
		});
		logEvent(
			"Transfer extended",
			`CODE: ${code}`,
			`EXTENSION_MINUTES: ${extensionMinutes}`,
			`EXPIRES_AT: ${finalExpiresAt instanceof Date ? finalExpiresAt.toISOString() : String(finalExpiresAt)}`,
		);

		return res.status(200).json({
			success: true,
			code,
			expiresAt: finalExpiresAt,
			extensionMinutes,
			extendedOnce: true,
		});
	} catch (error) {
		logError("EXTEND_ERROR", error, `CODE: ${req.params?.code || ""}`);
		return next(error);
	}
});

router.delete("/:code", validateCode, async (req, res, next) => {
	try {
		const { code } = req.params;
		const transfer = await findCurrentTransfer(code, { _id: 1, code: 1, isDeleted: 1, files: 1, ownershipToken: 1 });

		if (!transfer) {
			return res.status(404).json(buildErrorResponse(ERROR_CODES.TRANSFER_NOT_FOUND));
		}

		if (!validateOwnershipToken(transfer, req)) {
			return res.status(403).json(buildErrorResponse(ERROR_CODES.INVALID_REQUEST, 'Ownership token required to delete this transfer'));
		}

		if (!transfer.isDeleted) {
			// Atomic claim of the cancel: only one request marks the transfer cancelled,
			// even if the user double-taps the button on a flaky connection.
			const cancelResult = await Transfer.updateOne(
				{ _id: transfer._id, isDeleted: false },
				{
					$set: { isDeleted: true, cancelledAt: new Date(), deletionReason: "manual" },
					$unset: {
						qrDataUri: "",
						passwordHash: "",
						ownershipToken: "",
						"files.$[].inlineContent": "",
					},
					$push: {
						activity: {
							$each: [{
								event: "cancelled",
								device: getDeviceName(req.get("user-agent") || ""),
								ip: getClientIp(req),
								timestamp: new Date(),
							}],
							$slice: -200,
						},
					},
				},
			);
			if (cancelResult.modifiedCount > 0) {
				// Delete from R2 only after we've successfully claimed the cancel — otherwise
				// a duplicate request could double-delete (no-op but wasteful).
				await deleteFilesFromR2(transfer.files);
				invalidateTransferCache(code);
				clearTransferCountdown(code);
				emitToRoom(code, "transfer-cancelled", { code, status: "CANCELLED" });
				logEvent("Transfer cancelled", `CODE: ${code}`);
			}
		}

		return res.status(200).json({
			success: true,
			code,
		});
	} catch (error) {
		return next(error);
	}
});

router.post("/:code/burn-finalize", validateCode, async (req, res, next) => {
	try {
		const { code } = req.params;
		const transfer = await findCurrentTransfer(code, { _id: 1, code: 1, isDeleted: 1, cancelledAt: 1, burnAfterDownload: 1, burnClaimOwner: 1, claimantToken: 1, claimantSocketId: 1, files: 1, expiresAt: 1 });

		if (!transfer) {
			return res.status(404).json(buildErrorResponse(ERROR_CODES.TRANSFER_NOT_FOUND));
		}

		if (!transfer.burnAfterDownload) {
			return res.status(200).json({ success: true, code, status: getTransferStatus(transfer) || "ACTIVE" });
		}

		if (transfer.isDeleted) {
			return res.status(200).json({ success: true, code, status: "DELETED" });
		}

		if (!transfer.burnClaimOwner) {
			return res.status(409).json(buildErrorResponse(ERROR_CODES.SERVER_ERROR, "Burn session has not been claimed yet"));
		}

		if (!isBurnClaimOwner(transfer, req)) {
			return res.status(410).json(buildErrorResponse(ERROR_CODES.ALREADY_DOWNLOADED));
		}

		await deleteFilesFromR2(transfer.files);

		const finalizedAt = new Date();
		await Transfer.updateOne(
			{ _id: transfer._id, isDeleted: false },
			{
				$set: {
					isDeleted: true,
					burnFinalizedAt: finalizedAt,
					burnLastActiveAt: finalizedAt,
				},
				$unset: {
					qrDataUri: "",
					passwordHash: "",
					ownershipToken: "",
					"files.$[].inlineContent": "",
				},
				$push: {
					activity: {
						$each: [{
							event: "burned",
							device: getDeviceName(req.get("user-agent") || ""),
							ip: getClientIp(req),
							timestamp: finalizedAt,
						}],
						$slice: -200,
					},
				},
			},
		);
		invalidateTransferCache(code);

		clearTransferCountdown(code);
		emitToRoom(code, "transfer-deleted", { code, status: "DELETED", reason: "burn" });
		logEvent("Burn finalized", `CODE: ${code}`, `OWNER: ${getRequestFingerprint(req).slice(0, 12)}`);

		return res.status(200).json({ success: true, code, status: "DELETED" });
	} catch (error) {
		return next(error);
	}
});

// ── Nearby Visibility Toggle ──────────────────────────────────
router.patch("/:code/nearby", validateCode, sanitizeRequestBody, async (req, res, next) => {
	try {
		const { code } = req.params;
		const { nearbyVisible } = req.body || {};

		const transfer = await Transfer.findOne({ code, isDeleted: false });
		if (!transfer) {
			return res.status(404).json(buildErrorResponse(ERROR_CODES.TRANSFER_NOT_FOUND));
		}

		if (transfer.passwordProtected) {
			return res.status(400).json(buildErrorResponse(ERROR_CODES.INVALID_REQUEST, "Password-protected transfers cannot be discovered nearby"));
		}

		if (!validateOwnershipToken(transfer, req)) {
			return res.status(403).json(buildErrorResponse(ERROR_CODES.UNAUTHORIZED));
		}

		const isVisible = Boolean(nearbyVisible);
		transfer.nearbyVisible = isVisible;
		await transfer.save();
		invalidateTransferCache(code);

		// Notify subnet of update
		const { getIo } = require("../config/socket");
		const { getSubnet } = require("../utils/helpers");
		const io = getIo();
		const subnet = transfer.networkKey || getSubnet(transfer.senderIp);
		if (io && subnet) {
			const subnetRoom = `subnet:${subnet}`;
			io.to(subnetRoom).emit("nearby-refresh-needed", { code });
		}

		logEvent("Nearby visibility updated", `CODE: ${code}`, `VISIBLE: ${isVisible}`);
		return res.status(200).json({ success: true, code, nearbyVisible: isVisible });
	} catch (error) {
		return next(error);
	}
});

module.exports = router;

