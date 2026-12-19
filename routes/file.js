const express = require("express");

const Transfer = require("../models/Transfer");
const { rateLimitMetadata, rateLimitCodeLookup, recordCodeLookupFailure, clearCodeLookupFailures } = require("../middleware/rateLimiter");
const { validateCode } = require("../middleware/validateCode");
const { getClientIp, getDeviceName, isTransferExpired, getTransferStatus, isBurnClaimOwner, getRequestFingerprint, validateOwnershipToken } = require("../utils/helpers");
const { sanitizeString } = require("../middleware/inputValidator");
const { ERROR_CODES, buildErrorResponse } = require("../utils/constants");
const { getObjectFromR2 } = require("../services/fileManager");
const { emitToRoom } = require("../config/socket");
const { logError } = require("../utils/logger");
const { isValidDownloadTicket } = require("../utils/signedToken");
const download = require("./download");

const router = express.Router();

router.use((req, res, next) => {
	// Prevent metadata route caching.
	if (req.method === 'GET' && (req.path === '/' || /^\/?[A-Za-z0-9]{6,10}\/?$/.test(req.path))) {
		res.setHeader('Cache-Control', 'no-store');
	}
	next();
});

// Deduplicate views to avoid activity log bloat from polling.
const VIEW_DEDUPE_WINDOW_MS = Number(process.env.VIEW_DEDUPE_WINDOW_MS) > 0
	? Number(process.env.VIEW_DEDUPE_WINDOW_MS)
	: 30_000;
const recentViews = new Map(); // key: `${code}|${fingerprint}` → expiresAt

function shouldRecordView(code, fingerprint) {
	const key = `${code}|${fingerprint}`;
	const now = Date.now();
	const expiresAt = recentViews.get(key);
	if (expiresAt && expiresAt > now) return false;
	recentViews.set(key, now + VIEW_DEDUPE_WINDOW_MS);
	// Periodic cleanup to cap map size.
	if (recentViews.size > 5000) {
		for (const [k, exp] of recentViews) {
			if (exp <= now) recentViews.delete(k);
		}
	}
	return true;
}

async function findCurrentTransfer(code) {
	// The activity log can hold 200 entries and previews never read it.
	const active = await Transfer.findOne({ code, isDeleted: false }, { activity: 0 }).lean();
	if (active) return active;
	return Transfer.findOne({ code }, { activity: 0 }).sort({ createdAt: -1 }).lean();
}

// Who may see a password-protected transfer's names and text: the sender, the
// burn claimant, a holder of a signed download ticket, or someone sending the
// right password (wrong guesses count toward the 15-minute lock).
async function checkProtectedAccess(req, transfer) {
	if (!transfer.passwordProtected) return { ok: true };
	if (validateOwnershipToken(transfer, req) || isBurnClaimOwner(transfer, req)) return { ok: true };
	if (isValidDownloadTicket(download.getProvidedTicket(req), transfer)) return { ok: true };
	const provided = req.get("x-transfer-password");
	if (typeof provided !== "string" || !provided) return { ok: false, error: null };
	const result = await download.verifyTransferPassword(transfer, provided);
	return result.ok ? { ok: true } : { ok: false, error: result.error };
}

function maskedName(file, index) {
	const match = /\.[A-Za-z0-9]{1,10}$/.exec(String(file?.originalName || ""));
	return `Protected file ${index + 1}${match ? match[0].toLowerCase() : ""}`;
}

function publicFiles(transfer, hideNames) {
	return (transfer.files || []).map((file, index) => ({
		name: hideNames ? maskedName(file, index) : file.originalName,
		size: file.size,
		type: file.mimeType,
		icon: file.icon,
	}));
}

async function readTextFile(file, maxBytes = Infinity) {
	if (file.inlineContent) return String(file.inlineContent || "");
	const response = await getObjectFromR2(file.storedKey);
	const stream = response?.Body || response?.body;
	if (!stream) return null;
	const chunks = [];
	let total = 0;
	for await (const chunk of stream) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.length;
		chunks.push(buf);
		if (total > maxBytes) break;
	}
	return Buffer.concat(chunks).toString("utf-8");
}

function isTextShare(transfer) {
	return Array.isArray(transfer.files) && transfer.files.length === 1
		&& String(transfer.files[0].originalName || "").endsWith(".txt");
}

function isBurnLockedForRequester(transfer, req) {
	if (!transfer?.burnAfterDownload || !transfer?.burnClaimOwner || transfer?.isDeleted) {
		return false;
	}

	// Senders bypass burn restrictions.
	if (validateOwnershipToken(transfer, req)) {
		return false;
	}

	return !isBurnClaimOwner(transfer, req);
}

router.get("/:code", rateLimitCodeLookup, rateLimitMetadata, validateCode, async (req, res, next) => {
	try {
		const { code } = req.params;
		const clientIp = getClientIp(req);
		let transfer = await findCurrentTransfer(code);

		if (!transfer) {
			recordCodeLookupFailure(clientIp);
			return res.status(404).json(buildErrorResponse(ERROR_CODES.TRANSFER_NOT_FOUND));
		}

		if (transfer.isDeleted) {
			const isSender = validateOwnershipToken(transfer, req);
			const isClaimant = transfer.burnAfterDownload && isBurnClaimOwner(transfer, req);

			if (isSender || isClaimant) {
				const responseStatus = isSender
					? (transfer.cancelledAt ? "CANCELLED" : "DELETED")
					: "CONSUMED";

				let textPayload = null;
				if (transfer.files && transfer.files.length === 1 && transfer.files[0].originalName.endsWith('.txt')) {
					const file = transfer.files[0];
					if (file.inlineContent) {
						textPayload = {
							content: String(file.inlineContent || ''),
							title: file.originalName.replace(/\.txt$/i, ''),
						};
					} else {
						try {
							const response = await getObjectFromR2(file.storedKey);
							const stream = response?.Body || response?.body;
							if (stream) {
								const chunks = [];
								for await (const chunk of stream) {
									const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
									chunks.push(buf);
								}
								textPayload = {
									content: Buffer.concat(chunks).toString('utf-8'),
									title: file.originalName.replace(/\.txt$/i, ''),
								};
							}
						} catch {}
					}
				}

				return res.status(200).json({
					code: transfer.code,
					status: responseStatus,
					burnAfterDownload: transfer.burnAfterDownload,
					message: isSender ? "This transfer was deleted or cancelled" : "This transfer was burned after download",
					files: (transfer.files || []).map((file) => ({
						name: file.originalName,
						size: file.size,
						type: file.mimeType,
						icon: file.icon,
					})),
					totalSize: transfer.totalSize,
					fileCount: transfer.fileCount,
					expiresAt: transfer.expiresAt,
					createdAt: transfer.createdAt,
					senderDeviceName: transfer.senderDeviceName,
					text: textPayload,
				});
			}

			recordCodeLookupFailure(clientIp);
			// Handle burned transfers.
			if (transfer.burnAfterDownload && !transfer.cancelledAt) {
				return res.status(410).json(buildErrorResponse(ERROR_CODES.ALREADY_DOWNLOADED));
			}
			return res.status(404).json(buildErrorResponse(ERROR_CODES.TRANSFER_NOT_FOUND));
		}

		// Block access if another claimant is active — return an error so
		// the frontend never receives any file metadata, filenames, or previews.
		if (isBurnLockedForRequester(transfer, req)) {
			return res.status(423).json(buildErrorResponse(ERROR_CODES.BURN_TRANSFER_CLAIMED));
		}

		if (isTransferExpired(transfer)) {
			const isSender = validateOwnershipToken(transfer, req);
			if (!isSender) {
				recordCodeLookupFailure(clientIp);
			}
			const expiredFiles = publicFiles(transfer, Boolean(transfer.passwordProtected) && !isSender);
			return res.status(200).json({
				code: transfer.code,
				status: "EXPIRED",
				passwordProtected: Boolean(transfer.passwordProtected),
				files: expiredFiles,
				totalSize: transfer.totalSize,
				fileCount: transfer.fileCount,
				expiresAt: transfer.expiresAt,
				secondsRemaining: 0,
				burnAfterDownload: transfer.burnAfterDownload,
				senderDeviceName: transfer.senderDeviceName,
			});
		}

		// Active, valid transfer found
		clearCodeLookupFailures(clientIp);

		const receiverDevice = getDeviceName(req.get("user-agent") || "");
		const receiverIp = getClientIp(req);
		const secondsRemaining = transfer.expiresAt
			? Math.max(0, Math.ceil((new Date(transfer.expiresAt).getTime() - Date.now()) / 1000))
			: 0;

		let currentViewCount = Number(transfer.viewCount || 0);
		let currentDownloadCount = Number(transfer.downloadCount || 0);

		const isSender = validateOwnershipToken(transfer, req);
		const viewerFingerprint = getRequestFingerprint(req);
		if (!isSender && shouldRecordView(code, viewerFingerprint)) {
			const updatedTransfer = await Transfer.findOneAndUpdate(
				{ _id: transfer._id },
				{
					$inc: { viewCount: 1 },
					$push: {
						activity: {
							$each: [{
								event: "viewed",
								device: receiverDevice,
								ip: receiverIp,
								timestamp: new Date(),
							}],
							$slice: -200,
						},
					},
				},
				{ returnDocument: 'after', projection: { code: 1, viewCount: 1, downloadCount: 1 } }
			).lean();

			if (updatedTransfer) {
				currentViewCount = Number(updatedTransfer.viewCount || 0);
				currentDownloadCount = Number(updatedTransfer.downloadCount || 0);
				emitToRoom(code, "stats-updated", {
					code: updatedTransfer.code,
					viewCount: currentViewCount,
					downloadCount: currentDownloadCount,
				});
			}

			emitToRoom(code, "activity-updated", { code, event: "viewed" });
		}

		// Inline small text shares to save a round-trip. Protected shares need the
		// password (or a ticket); burn shares are only revealed to their claimant,
		// and opening the page with a claimant token is what claims them.
		const access = await checkProtectedAccess(req, transfer);
		let textPayload = null;
		if (access.ok && isTextShare(transfer)) {
			try {
				let canReadText = true;
				if (transfer.burnAfterDownload && !isSender && !isBurnClaimOwner(transfer, req)) {
					const claim = await download.claimBurnDownload(transfer, req);
					canReadText = Boolean(claim?.transfer);
					if (claim?.claimedNow) download.announceBurnClaim(code, claim.transfer);
				}
				if (canReadText) {
					const file = transfer.files[0];
					const content = await readTextFile(file, 256 * 1024);
					if (content !== null) {
						textPayload = { content, title: file.originalName.replace(/\.txt$/i, "") };
					}
				}
			} catch (err) {
				// Non-fatal: the frontend can fetch via the /text route.
				logError("Failed to inline text content for metadata", err, `CODE: ${code}`);
			}
		}

		return res.status(200).json({
			code: transfer.code,
			status: (transfer.burnAfterDownload && !validateOwnershipToken(transfer, req) && isBurnClaimOwner(transfer, req)) ? "ACTIVE" : getTransferStatus(transfer),
			passwordProtected: Boolean(transfer.passwordProtected),
			filesHidden: !access.ok,
			passwordLocked: Boolean(access.error && access.error.status === 429),
			files: publicFiles(transfer, !access.ok),
			totalSize: transfer.totalSize,
			fileCount: transfer.fileCount,
			expiresAt: transfer.expiresAt,
			createdAt: transfer.createdAt,
			secondsRemaining,
			burnAfterDownload: transfer.burnAfterDownload,
			senderDeviceName: transfer.senderDeviceName,
			nearbyVisible: transfer.nearbyVisible !== false,
			text: textPayload,
			viewCount: currentViewCount,
			downloadCount: currentDownloadCount,
		});
	} catch (error) {
		return next(error);
	}
});

// Get text content for text shares
router.get("/:code/text", rateLimitCodeLookup, validateCode, async (req, res, next) => {
	try {
		const { code } = req.params;
		const clientIp = getClientIp(req);
		let transfer = await findCurrentTransfer(code);

		if (!transfer) {
			recordCodeLookupFailure(clientIp);
			return res.status(404).json(buildErrorResponse(ERROR_CODES.TRANSFER_NOT_FOUND));
		}

		const isSender = validateOwnershipToken(transfer, req);
		if (transfer.isDeleted) {
			const isClaimant = transfer.burnAfterDownload && isBurnClaimOwner(transfer, req);
			if (!isSender && !isClaimant) {
				return res.status(410).json(buildErrorResponse(ERROR_CODES.ALREADY_DOWNLOADED));
			}
		}

		if (isTransferExpired(transfer)) {
			return res.status(410).json(buildErrorResponse(ERROR_CODES.TRANSFER_EXPIRED));
		}

		if (!isTextShare(transfer)) {
			return res.status(400).json(buildErrorResponse(ERROR_CODES.INVALID_REQUEST, "Not a text share"));
		}

		const access = await checkProtectedAccess(req, transfer);
		if (!access.ok) {
			const error = access.error || { status: 401, body: buildErrorResponse(ERROR_CODES.PASSWORD_REQUIRED) };
			return res.status(error.status).json(error.body);
		}

		// Burn text is a one-time read: only the claimant gets it.
		if (transfer.burnAfterDownload && !transfer.isDeleted && !isSender && !isBurnClaimOwner(transfer, req)) {
			const claim = await download.claimBurnDownload(transfer, req);
			if (!claim?.transfer) {
				return res.status(410).json(buildErrorResponse(ERROR_CODES.ALREADY_DOWNLOADED));
			}
			if (claim.claimedNow) download.announceBurnClaim(code, claim.transfer);
		}

		const file = transfer.files[0];
		const content = await readTextFile(file);
		if (content === null) {
			return res.status(404).json(buildErrorResponse(ERROR_CODES.FILE_NOT_FOUND));
		}

		return res.status(200).json({
			success: true,
			data: {
				content,
				title: file.originalName.replace(/\.txt$/i, ""),
			},
		});
	} catch (error) {
		return next(error);
	}
});

module.exports = router;
