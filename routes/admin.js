'use strict';

const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const AdminSession = require('../models/AdminSession');
const AdminAudit = require('../models/AdminAudit');
const AdminSettings = require('../models/AdminSettings');
const { version: pkgVersion } = require('../package.json');
const Transfer = require('../models/Transfer');
const {
	generateSecret,
	verifyTOTP,
	matchTOTPStep,
	getOtpAuthUrl,
	generateQrCodeDataUri,
	generateBackupCodes,
	hashBackupCode,
} = require('../utils/totp');
const {
	isAdminEnabled,
	signAdminToken,
	requireAdmin,
	maskIp,
	getSessionTtlMinutes,
	rememberSession,
	forgetSession,
} = require('../utils/adminAuth');
const {
	rateLimitAdminLogin,
	rateLimitReport,
	recordAdminLoginFailure,
	clearAdminLoginFailures,
} = require('../middleware/rateLimiter');
const {
	getOverviewStats,
	getTimeseries,
	getTrafficPages,
	getTrafficSources,
	getTrafficCountries,
	getTrafficDevices,
	getTrafficHours,
	getTrafficCrawlers,
	getFunnel,
	getBreakdowns,
	listTransfers,
	getTransferDetails,
} = require('../services/adminAnalytics');
const { deleteFilesFromR2 } = require('../services/fileManager');
const { emitToRoom, clearTransferCountdown, getSocketConnectedCount, emitToAdminNamespace } = require('../config/socket');
const { getClientIp, getDeviceName } = require('../utils/helpers');
const { getMongoStatus } = require('../config/db');
const { isR2Configured } = require('../config/r2');
const { logEvent, logError } = require('../utils/logger');
const { getPerformanceSnapshot } = require('../utils/performance');
const PageView = require('../models/PageView');

const router = express.Router();

// Pre-computed dummy bcrypt hash to ensure constant-time response on wrong username
const DUMMY_BCRYPT_HASH = '$2b$12$eS/whaMJcypEep5pHS7lUeU5Xnql8QsJUGqMGocyFvtWMO5d6hWai';

function timingSafeStringEqual(a, b) {
	if (typeof a !== 'string' || typeof b !== 'string') return false;
	const aHash = crypto.createHash('sha256').update(a).digest();
	const bHash = crypto.createHash('sha256').update(b).digest();
	return crypto.timingSafeEqual(aHash, bHash);
}

// ── Auth Endpoints ─────────────────────────────────────────────

/**
 * POST /api/admin/login
 */
// Accepts a TOTP code once: the matched time step must be newer than the last
// one used, and the update is conditional so two parallel logins can't share it.
async function consumeTotp(code, secret) {
	const step = matchTOTPStep(code, secret);
	if (step < 0) return false;
	const result = await AdminSettings.updateOne(
		{ key: 'global', $or: [{ lastTotpStep: { $lt: step } }, { lastTotpStep: { $exists: false } }, { lastTotpStep: null }] },
		{ $set: { lastTotpStep: step } },
	);
	return result.modifiedCount === 1;
}

async function isAdminPasswordValid(password) {
	if (typeof password !== 'string' || !password) return false;
	const configuredHash = process.env.ADMIN_PASSWORD_HASH || DUMMY_BCRYPT_HASH;
	return bcrypt.compare(password, configuredHash);
}

// Creates a session row and its signed token.
async function createAdminSession(username, ipMasked, ua) {
	const nowMs = Date.now();
	const expSec = Math.floor((nowMs + getSessionTtlMinutes() * 60 * 1000) / 1000);
	const jti = crypto.randomUUID();
	const token = signAdminToken({
		sub: 'admin',
		username,
		jti,
		iat: Math.floor(nowMs / 1000),
		exp: expSec,
	});
	await AdminSession.create({
		jti,
		username,
		ipMasked,
		ua,
		createdAt: new Date(nowMs),
		expiresAt: new Date(expSec * 1000),
	});
	rememberSession(jti);
	return { token, jti, expSec };
}

// CSV cells: quote everything and neutralise spreadsheet formulas.
function csvCell(value) {
	let text = value === null || value === undefined ? '' : String(value);
	if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
	return `"${text.replace(/"/g, '""')}"`;
}

router.post('/login', rateLimitAdminLogin, async (req, res) => {
	if (!isAdminEnabled()) {
		return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found' } });
	}

	res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
	res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');

	const { username, password, totpCode } = req.body || {};
	const ip = getClientIp(req) || 'unknown';
	const ipMasked = maskIp(ip);
	const ua = getDeviceName(req.get('user-agent') || '');

	if (!username || !password || typeof username !== 'string' || typeof password !== 'string' || username.length > 64 || password.length > 128) {
		recordAdminLoginFailure(ip);
		await AdminAudit.create({
			action: 'login_failed',
			username: String(username || '').slice(0, 32),
			ipMasked,
			ua,
			details: { reason: 'invalid_format' },
		}).catch(() => {});

		emitToAdminNamespace('admin-login-failed', { ipMasked, timestamp: new Date() });
		return res.status(401).json({ error: 'Invalid credentials' });
	}

	const configuredUsername = process.env.ADMIN_USERNAME || '';
	const configuredHash = process.env.ADMIN_PASSWORD_HASH || DUMMY_BCRYPT_HASH;

	const isUserValid = timingSafeStringEqual(username.trim(), configuredUsername.trim());
	// ALWAYS execute bcrypt compare even if username is invalid to prevent timing attacks
	const isPassValid = await bcrypt.compare(password, isUserValid ? configuredHash : DUMMY_BCRYPT_HASH);

	if (!isUserValid || !isPassValid) {
		const retryAfter = recordAdminLoginFailure(ip);
		await AdminAudit.create({
			action: 'login_failed',
			username: username.slice(0, 32),
			ipMasked,
			ua,
			details: { reason: 'credential_mismatch' },
		}).catch(() => {});

		emitToAdminNamespace('admin-login-failed', { ipMasked, timestamp: new Date() });

		if (retryAfter) {
			res.setHeader('Retry-After', String(retryAfter));
			return res.status(429).json({
				error: 'Too many failed login attempts. Account temporarily locked.',
				retryAfter,
			});
		}

		return res.status(401).json({ error: 'Invalid credentials' });
	}

	// 2FA Verification if enabled
	const adminSettings = await AdminSettings.findOne({ key: 'global' }).lean();
	if (adminSettings && adminSettings.twoFactorEnabled) {
		const cleanTotp = String(totpCode || '').trim();
		if (!cleanTotp) {
			return res.status(200).json({
				require2FA: true,
				message: 'Two-factor authentication code required',
			});
		}

		let isTotpValid = await consumeTotp(cleanTotp, adminSettings.twoFactorSecret);
		let usedBackupCodeIndex = -1;

		// Check backup recovery codes if TOTP fails
		if (!isTotpValid && Array.isArray(adminSettings.backupCodes) && adminSettings.backupCodes.length > 0) {
			const inputHash = hashBackupCode(cleanTotp);
			for (let i = 0; i < adminSettings.backupCodes.length; i++) {
				const bc = adminSettings.backupCodes[i];
				if (!bc.used && timingSafeStringEqual(bc.codeHash, inputHash)) {
					isTotpValid = true;
					usedBackupCodeIndex = i;
					break;
				}
			}
		}

		if (!isTotpValid) {
			const retryAfter = recordAdminLoginFailure(ip);
			await AdminAudit.create({
				action: 'login_failed',
				username: configuredUsername,
				ipMasked,
				ua,
				details: { reason: 'invalid_2fa_code' },
			}).catch(() => {});

			emitToAdminNamespace('admin-login-failed', { ipMasked, timestamp: new Date() });

			if (retryAfter) {
				res.setHeader('Retry-After', String(retryAfter));
				return res.status(429).json({
					error: 'Too many failed login attempts. Account temporarily locked.',
					retryAfter,
				});
			}

			return res.status(401).json({ error: 'Invalid 2FA code or backup recovery code' });
		}

		if (usedBackupCodeIndex !== -1) {
			await AdminSettings.updateOne(
				{ key: 'global' },
				{
					$set: {
						[`backupCodes.${usedBackupCodeIndex}.used`]: true,
						[`backupCodes.${usedBackupCodeIndex}.usedAt`]: new Date(),
					},
				}
			);
			logEvent('Admin signed in with backup recovery code', `USER: ${configuredUsername}`);
		}
	}

	// Login Successful: Clear failure tracker
	clearAdminLoginFailures(ip);

	const { token, expSec } = await createAdminSession(configuredUsername, ipMasked, ua);

	// Audit write doesn't block the response.
	AdminAudit.create({
		action: 'login_success',
		username: configuredUsername,
		ipMasked,
		ua,
	}).catch(() => {});

	logEvent('Admin login success', `USER: ${configuredUsername}`, `IP: ${ipMasked}`);

	return res.status(200).json({
		success: true,
		token,
		username: configuredUsername,
		expiresAt: new Date(expSec * 1000).toISOString(),
	});
});

// ── 2FA Authentication Endpoints ───────────────────────────────

/**
 * GET /api/admin/2fa/status
 */
router.get('/2fa/status', requireAdmin, async (req, res) => {
	try {
		const settings = await AdminSettings.findOne({ key: 'global' }).lean();
		const remainingBackupCodes = (settings?.backupCodes || []).filter((bc) => !bc.used).length;
		return res.status(200).json({
			enabled: Boolean(settings?.twoFactorEnabled),
			confirmedAt: settings?.twoFactorConfirmedAt || null,
			backupCodesRemaining: remainingBackupCodes,
		});
	} catch (error) {
		logError('Get 2FA status error', error);
		return res.status(500).json({ error: 'Failed to retrieve 2FA status' });
	}
});

/**
 * POST /api/admin/2fa/setup
 */
router.post('/2fa/setup', requireAdmin, async (req, res) => {
	try {
		// A stolen session alone must not be able to enrol (or swap) the
		// authenticator, so setup asks for the admin password again.
		if (!(await isAdminPasswordValid((req.body || {}).password))) {
			return res.status(403).json({ error: 'Enter the current admin password to set up 2FA.' });
		}
		const secret = generateSecret(20);
		const label = req.admin.username || 'Admin';
		const otpAuthUrl = getOtpAuthUrl(secret, label, 'SwiftShare');
		const qrCodeDataUrl = await generateQrCodeDataUri(otpAuthUrl);
		const backupCodes = generateBackupCodes(8);

		const hashedCodes = backupCodes.map((code) => ({
			codeHash: hashBackupCode(code),
			used: false,
		}));

		await AdminSettings.findOneAndUpdate(
			{ key: 'global' },
			{
				$set: {
					pendingTwoFactorSecret: secret,
					pendingBackupCodes: hashedCodes,
				},
			},
			{ upsert: true, new: true }
		);

		return res.status(200).json({
			secret,
			otpAuthUrl,
			qrCodeDataUrl,
			backupCodes,
		});
	} catch (error) {
		logError('2FA setup error', error);
		return res.status(500).json({ error: 'Failed to generate 2FA setup details' });
	}
});

/**
 * POST /api/admin/2fa/verify
 */
router.post('/2fa/verify', requireAdmin, async (req, res) => {
	try {
		const { token } = req.body || {};
		const cleanToken = String(token || '').trim();

		const settings = await AdminSettings.findOne({ key: 'global' });
		if (!settings || !settings.pendingTwoFactorSecret) {
			return res.status(400).json({ error: 'No 2FA setup in progress. Please start setup again.' });
		}

		const verifiedStep = matchTOTPStep(cleanToken, settings.pendingTwoFactorSecret);
		const isValid = verifiedStep >= 0;
		if (!isValid) {
			return res.status(400).json({ error: 'Invalid 6-digit verification code. Please check your authenticator app.' });
		}

		settings.twoFactorEnabled = true;
		settings.twoFactorSecret = settings.pendingTwoFactorSecret;
		settings.pendingTwoFactorSecret = '';
		if (settings.pendingBackupCodes && settings.pendingBackupCodes.length > 0) {
			settings.backupCodes = settings.pendingBackupCodes;
			settings.pendingBackupCodes = [];
		}
		settings.twoFactorConfirmedAt = new Date();
		settings.lastTotpStep = verifiedStep;
		await settings.save();

		await AdminAudit.create({
			action: '2fa_enabled',
			username: req.admin.username,
			ipMasked: maskIp(getClientIp(req)),
			ua: getDeviceName(req.get('user-agent') || ''),
		}).catch(() => {});

		logEvent('Admin 2FA enabled', `USER: ${req.admin.username}`);

		return res.status(200).json({
			success: true,
			message: 'Two-factor authentication has been successfully activated!',
		});
	} catch (error) {
		logError('2FA verify error', error);
		return res.status(500).json({ error: 'Failed to verify 2FA code' });
	}
});

/**
 * POST /api/admin/2fa/disable
 */
router.post('/2fa/disable', requireAdmin, async (req, res) => {
	try {
		const { password, token } = req.body || {};
		const isPassValid = await isAdminPasswordValid(password);

		const settings = await AdminSettings.findOne({ key: 'global' });
		const isTokenValid = (token && settings?.twoFactorSecret)
			? await consumeTotp(String(token).trim(), settings.twoFactorSecret)
			: false;

		if (!isPassValid && !isTokenValid) {
			return res.status(403).json({ error: 'Current admin password or valid 2FA code is required to disable 2FA.' });
		}

		if (settings) {
			settings.twoFactorEnabled = false;
			settings.twoFactorSecret = '';
			settings.pendingTwoFactorSecret = '';
			settings.backupCodes = [];
			settings.twoFactorConfirmedAt = null;
			settings.lastTotpStep = 0;
			await settings.save();
		}

		await AdminAudit.create({
			action: '2fa_disabled',
			username: req.admin.username,
			ipMasked: maskIp(getClientIp(req)),
			ua: getDeviceName(req.get('user-agent') || ''),
		}).catch(() => {});

		logEvent('Admin 2FA disabled', `USER: ${req.admin.username}`);

		return res.status(200).json({
			success: true,
			message: 'Two-factor authentication has been disabled.',
		});
	} catch (error) {
		logError('2FA disable error', error);
		return res.status(500).json({ error: 'Failed to disable 2FA' });
	}
});

/**
 * POST /api/admin/2fa/backup-codes/regenerate
 */
router.post('/2fa/backup-codes/regenerate', requireAdmin, async (req, res) => {
	try {
		const { password, token } = req.body || {};
		const settings = await AdminSettings.findOne({ key: 'global' });

		if (!settings || !settings.twoFactorEnabled) {
			return res.status(400).json({ error: 'Two-factor authentication is not enabled.' });
		}

		const isPassValid = await isAdminPasswordValid(password);
		const isTokenValid = (token && settings.twoFactorSecret)
			? await consumeTotp(String(token).trim(), settings.twoFactorSecret)
			: false;

		if (!isPassValid && !isTokenValid) {
			return res.status(403).json({ error: 'Enter your admin password or current 2FA code to regenerate backup codes.' });
		}

		const backupCodes = generateBackupCodes(8);
		settings.backupCodes = backupCodes.map((code) => ({
			codeHash: hashBackupCode(code),
			used: false,
		}));
		await settings.save();

		await AdminAudit.create({
			action: '2fa_backup_regenerated',
			username: req.admin.username,
			ipMasked: maskIp(getClientIp(req)),
			ua: getDeviceName(req.get('user-agent') || ''),
		}).catch(() => {});

		logEvent('Admin 2FA backup codes regenerated', `USER: ${req.admin.username}`);

		return res.status(200).json({
			backupCodes,
			backupCodesRemaining: backupCodes.length,
		});
	} catch (error) {
		logError('2FA backup regenerate error', error);
		return res.status(500).json({ error: 'Failed to regenerate backup codes' });
	}
});

/**
 * GET /api/admin/session
 */
// Sliding session: once a token has used up a third of its lifetime, swap it
// for a fresh one, so an admin who opens the panel now and then stays signed in.
router.get('/session', requireAdmin, async (req, res) => {
	try {
		const nowSec = Math.floor(Date.now() / 1000);
		const ttlSec = getSessionTtlMinutes() * 60;
		const remaining = req.admin.exp - nowSec;
		if (remaining < (ttlSec * 2) / 3) {
			const ipMasked = maskIp(getClientIp(req));
			const ua = getDeviceName(req.get('user-agent') || '');
			const { token, expSec } = await createAdminSession(req.admin.username, ipMasked, ua);
			// Retire the old token after a 2-minute grace period, so requests
			// already in flight with it still succeed but it can't live on.
			await AdminSession.updateOne(
				{ jti: req.admin.jti },
				{ $set: { expiresAt: new Date(Date.now() + 2 * 60 * 1000) } },
			).catch(() => {});
			forgetSession(req.admin.jti);
			return res.status(200).json({
				ok: true,
				username: req.admin.username,
				token,
				expiresAt: new Date(expSec * 1000).toISOString(),
			});
		}
		return res.status(200).json({
			ok: true,
			username: req.admin.username,
			expiresAt: new Date(req.admin.exp * 1000).toISOString(),
		});
	} catch (error) {
		logError('Admin session refresh error', error);
		return res.status(200).json({
			ok: true,
			username: req.admin.username,
			expiresAt: new Date(req.admin.exp * 1000).toISOString(),
		});
	}
});

/**
 * POST /api/admin/logout
 */
router.post('/logout', requireAdmin, async (req, res) => {
	try {
		await AdminSession.deleteOne({ jti: req.admin.jti });
		forgetSession(req.admin.jti);
		await AdminAudit.create({
			action: 'logout',
			username: req.admin.username,
			ipMasked: maskIp(getClientIp(req)),
			ua: getDeviceName(req.get('user-agent') || ''),
		}).catch(() => {});

		return res.status(200).json({ success: true });
	} catch (error) {
		logError('Admin logout error', error);
		return res.status(500).json({ error: 'Failed to logout session' });
	}
});

/**
 * POST /api/admin/logout-all
 */
router.post('/logout-all', requireAdmin, async (req, res) => {
	try {
		await AdminSession.deleteMany({});
		forgetSession();
		await AdminAudit.create({
			action: 'logout_all',
			username: req.admin.username,
			ipMasked: maskIp(getClientIp(req)),
			ua: getDeviceName(req.get('user-agent') || ''),
		}).catch(() => {});

		return res.status(200).json({ success: true, message: 'All admin sessions terminated' });
	} catch (error) {
		logError('Admin logout-all error', error);
		return res.status(500).json({ error: 'Failed to terminate all sessions' });
	}
});

// ── Analytics & KPI Endpoints (All requireAdmin) ────────────────

router.get('/overview', requireAdmin, async (req, res) => {
	try {
		const stats = await getOverviewStats(req.query.range || '7d');
		res.status(200).json(stats);
	} catch (error) {
		logError('Admin overview error', error);
		res.status(500).json({ error: 'Failed to compute overview stats' });
	}
});

router.get('/timeseries', requireAdmin, async (req, res) => {
	try {
		const metric = req.query.metric || 'pageviews';
		const range = req.query.range || '7d';
		const series = await getTimeseries(metric, range);
		res.status(200).json(series);
	} catch (error) {
		logError('Admin timeseries error', error);
		res.status(500).json({ error: 'Failed to compute timeseries data' });
	}
});

router.get('/traffic/pages', requireAdmin, async (req, res) => {
	try {
		const pages = await getTrafficPages(req.query.range || '7d');
		res.status(200).json(pages);
	} catch (error) {
		logError('Admin traffic pages error', error);
		res.status(500).json({ error: 'Failed to compute top pages' });
	}
});

router.get('/traffic/sources', requireAdmin, async (req, res) => {
	try {
		const sources = await getTrafficSources(req.query.range || '7d');
		res.status(200).json(sources);
	} catch (error) {
		logError('Admin traffic sources error', error);
		res.status(500).json({ error: 'Failed to compute traffic sources' });
	}
});

router.get('/traffic/countries', requireAdmin, async (req, res) => {
	try {
		const countries = await getTrafficCountries(req.query.range || '7d');
		res.status(200).json(countries);
	} catch (error) {
		logError('Admin traffic countries error', error);
		res.status(500).json({ error: 'Failed to compute country metrics' });
	}
});

router.get('/traffic/devices', requireAdmin, async (req, res) => {
	try {
		const devices = await getTrafficDevices(req.query.range || '7d');
		res.status(200).json(devices);
	} catch (error) {
		logError('Admin traffic devices error', error);
		res.status(500).json({ error: 'Failed to compute device metrics' });
	}
});

router.get('/traffic/hours', requireAdmin, async (req, res) => {
	try {
		const grid = await getTrafficHours(req.query.range || '7d');
		res.status(200).json({ grid });
	} catch (error) {
		logError('Admin traffic hours error', error);
		res.status(500).json({ error: 'Failed to compute heatmap' });
	}
});

router.get('/traffic/crawlers', requireAdmin, async (req, res) => {
	try {
		const crawlers = await getTrafficCrawlers(req.query.range || '7d');
		res.status(200).json(crawlers);
	} catch (error) {
		logError('Admin traffic crawlers error', error);
		res.status(500).json({ error: 'Failed to compute crawler stats' });
	}
});

router.get('/funnel', requireAdmin, async (req, res) => {
	try {
		const funnel = await getFunnel(req.query.range || '7d');
		res.status(200).json(funnel);
	} catch (error) {
		logError('Admin funnel error', error);
		res.status(500).json({ error: 'Failed to compute conversion funnel' });
	}
});

router.get('/breakdowns', requireAdmin, async (req, res) => {
	try {
		const breakdowns = await getBreakdowns(req.query.range || '7d');
		res.status(200).json(breakdowns);
	} catch (error) {
		logError('Admin breakdowns error', error);
		res.status(500).json({ error: 'Failed to compute breakdowns' });
	}
});

// ── Transfer Management ──────────────────────────────────────

router.get('/transfers', requireAdmin, async (req, res) => {
	try {
		const result = await listTransfers(req.query);
		res.status(200).json(result);
	} catch (error) {
		logError('Admin list transfers error', error);
		res.status(500).json({ error: 'Failed to retrieve transfers' });
	}
});

router.get('/transfers/:code', requireAdmin, async (req, res) => {
	try {
		const transfer = await getTransferDetails(req.params.code);
		if (!transfer) {
			return res.status(404).json({ error: 'Transfer not found' });
		}
		res.status(200).json(transfer);
	} catch (error) {
		logError('Admin transfer details error', error);
		res.status(500).json({ error: 'Failed to retrieve transfer details' });
	}
});

/**
 * POST /api/admin/transfers/:code/expire — Force expire / delete a transfer
 */
router.post('/transfers/:code/expire', requireAdmin, async (req, res) => {
	try {
		const { confirm } = req.body || {};
		if (confirm !== 'EXPIRE') {
			return res.status(400).json({ error: 'Confirmation required: body must include { confirm: "EXPIRE" }' });
		}

		const code = String(req.params.code || '').toUpperCase().trim();
		const transfer = await Transfer.findOne({ code }).lean();

		if (!transfer) {
			return res.status(404).json({ error: 'Transfer not found' });
		}

		if (transfer.isDeleted) {
			return res.status(200).json({ success: true, message: 'Transfer already deleted/expired' });
		}

		// Delete R2 objects
		try {
			await deleteFilesFromR2(transfer.files);
		} catch (r2Err) {
			logError('Force expire R2 delete error', r2Err, `CODE: ${code}`);
		}

		const expiredAt = new Date();
		await Transfer.updateOne(
			{ _id: transfer._id },
			{
				$set: {
					isDeleted: true,
					deletionReason: 'expired',
					expiredAt,
				},
				$unset: {
					qrDataUri: '',
					passwordHash: '',
					ownershipToken: '',
					'files.$[].inlineContent': '',
				},
				$push: {
					activity: {
						event: 'expired',
						device: `Admin (${req.admin.username})`,
						ip: maskIp(getClientIp(req)),
						timestamp: expiredAt,
					},
				},
			}
		);

		clearTransferCountdown(code);
		emitToRoom(code, 'transfer-deleted', { code, status: 'DELETED', reason: 'admin_expired' });
		emitToAdminNamespace('transfer-expired', { code, by: req.admin.username, timestamp: expiredAt });

		await AdminAudit.create({
			action: 'expire_transfer',
			username: req.admin.username,
			ipMasked: maskIp(getClientIp(req)),
			ua: getDeviceName(req.get('user-agent') || ''),
			details: { code, totalSize: transfer.totalSize, fileCount: transfer.fileCount },
		}).catch(() => {});

		logEvent('Admin force-expired transfer', `CODE: ${code}`, `ADMIN: ${req.admin.username}`);

		return res.status(200).json({ success: true, code, status: 'DELETED' });
	} catch (error) {
		logError('Admin expire transfer error', error);
		return res.status(500).json({ error: 'Failed to expire transfer' });
	}
});

// ── System Health & Audit ────────────────────────────────────

router.get('/system', requireAdmin, async (req, res) => {
	try {
		const perf = typeof getPerformanceSnapshot === 'function' ? getPerformanceSnapshot() : {};
		const memoryUsage = process.memoryUsage();

		res.status(200).json({
			status: 'ok',
			version: pkgVersion || process.env.npm_package_version || '0.8.1',
			uptime: process.uptime(),
			timestamp: new Date().toISOString(),
			services: {
				mongodb: { status: getMongoStatus() === 'connected' ? 'healthy' : 'degraded' },
				r2: { status: isR2Configured ? 'healthy' : 'disconnected' },
				redis: { status: process.env.UPSTASH_REDIS_REST_URL ? 'healthy' : 'fallback_memory' },
			},
			memory: {
				heapUsedMB: Math.round(memoryUsage.heapUsed / 1024 / 1024),
				heapTotalMB: Math.round(memoryUsage.heapTotal / 1024 / 1024),
				rssMB: Math.round(memoryUsage.rss / 1024 / 1024),
			},
			sockets: {
				connectedCount: getSocketConnectedCount(),
			},
			performance: perf,
		});
	} catch (error) {
		logError('Admin system health error', error);
		res.status(500).json({ error: 'Failed to retrieve system status' });
	}
});

router.get('/audit', requireAdmin, async (req, res) => {
	try {
		// ?action=abuse_report shows only that kind, so reports aren't pushed
		// out of the last 100 by sign-ins.
		const action = String(req.query.action || '');
		const filter = /^[a-z_]{1,40}$/.test(action) ? { action } : {};
		const audits = await AdminAudit.find(filter, {
			ts: 1,
			action: 1,
			username: 1,
			ipMasked: 1,
			ua: 1,
			details: 1,
		})
			.sort({ ts: -1 })
			.limit(100)
			.lean()
			.maxTimeMS(4000);

		res.status(200).json(audits);
	} catch (error) {
		logError('Admin audit query error', error);
		res.status(500).json({ error: 'Failed to retrieve audit log' });
	}
});

// ── CSV Export ───────────────────────────────────────────────

router.get('/export', requireAdmin, async (req, res) => {
	try {
		const type = String(req.query.type || 'summary').toLowerCase();
		const range = String(req.query.range || '7d');

		if (type === 'transfers') {
			res.setHeader('Content-Type', 'text/csv; charset=utf-8');
			res.setHeader('Content-Disposition', `attachment; filename="swiftshare-transfers-${range}-${Date.now()}.csv"`);

			res.write('Code,Status,Kind,Files,Size (Bytes),Downloads,Views,Burn,Password,Created At,Expires At,Device\n');

			const cursor = Transfer.find({}, {
				code: 1,
				isDeleted: 1,
				cancelledAt: 1,
				burnAfterDownload: 1,
				claimantToken: 1,
				expiresAt: 1,
				expiredAt: 1,
				deletionReason: 1,
				kind: 1,
				fileCount: 1,
				totalSize: 1,
				downloadCount: 1,
				viewCount: 1,
				passwordProtected: 1,
				createdAt: 1,
				senderDeviceName: 1,
			}).sort({ createdAt: -1 }).limit(5000).cursor();

			for await (const t of cursor) {
				let status = 'ACTIVE';
				if (t.isDeleted && t.cancelledAt) status = 'CANCELLED';
				else if (t.deletionReason === 'expired' || t.expiredAt || (t.expiresAt && new Date(t.expiresAt).getTime() < Date.now())) status = 'EXPIRED';
				else if (t.burnAfterDownload && t.claimantToken) status = 'CLAIMED';
				else if (t.isDeleted) status = 'DELETED';

				const row = [
					t.code,
					status,
					t.kind || 'file',
					t.fileCount,
					t.totalSize,
					t.downloadCount,
					t.viewCount,
					t.burnAfterDownload ? 'true' : 'false',
					t.passwordProtected ? 'true' : 'false',
					t.createdAt ? t.createdAt.toISOString() : '',
					t.expiresAt ? t.expiresAt.toISOString() : '',
					t.senderDeviceName || 'Unknown',
				].map(csvCell).join(',');

				res.write(`${row}\n`);
			}
			res.end();
			return;
		}

		if (type === 'traffic') {
			res.setHeader('Content-Type', 'text/csv; charset=utf-8');
			res.setHeader('Content-Disposition', `attachment; filename="swiftshare-traffic-${range}-${Date.now()}.csv"`);

			res.write('Timestamp,Route,Device,Browser,OS,Country,Referrer Host,UTM Source,Is Bot\n');

			const cursor = PageView.find({}).sort({ ts: -1 }).limit(5000).cursor();
			for await (const pv of cursor) {
				const row = [
					pv.ts ? pv.ts.toISOString() : '',
					pv.route,
					pv.device,
					pv.browser,
					pv.os,
					pv.country || '',
					pv.refHost || '',
					pv.utm?.source || '',
					pv.isBot ? 'true' : 'false',
				].map(csvCell).join(',');
				res.write(`${row}\n`);
			}
			res.end();
			return;
		}

		// Summary Export (JSON format)
		const summary = await getOverviewStats(range);
		res.setHeader('Content-Type', 'application/json');
		res.setHeader('Content-Disposition', `attachment; filename="swiftshare-summary-${range}-${Date.now()}.json"`);
		res.send(JSON.stringify(summary, null, 2));
	} catch (error) {
		logError('Admin export error', error);
		res.status(500).json({ error: 'Failed to generate export' });
	}
});

// ── Report Abuse ──────────────────────────────────────────────

router.post('/report-abuse', rateLimitReport, async (req, res) => {
	// Public endpoint — no auth required so users can report harmful content
	res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');

	const { code, reason } = req.body || {};

	if (!reason || typeof reason !== 'string' || reason.trim().length < 5) {
		return res.status(400).json({ error: 'A description of the abuse is required (min 5 characters).' });
	}

	const safeCode = typeof code === 'string' ? code.trim().toUpperCase().slice(0, 12) : '';
	const safeReason = reason.trim().slice(0, 2000);
	const ip = getClientIp(req) || 'unknown';
	const ipMasked = maskIp(ip);
	const ua = getDeviceName(req.get('user-agent') || '');

	try {
		await AdminAudit.create({
			action: 'abuse_report',
			username: 'anonymous',
			ipMasked,
			ua,
			details: { code: safeCode || null, reason: safeReason },
		});

		// Notify admin socket in real-time
		emitToAdminNamespace('abuse-report', {
			code: safeCode || null,
			reason: safeReason.slice(0, 200),
			ipMasked,
			timestamp: new Date(),
		});

		logEvent('Abuse report received', `CODE: ${safeCode || 'none'}`, `IP: ${ipMasked}`);

		return res.status(200).json({ success: true, message: 'Report received for review.' });
	} catch (error) {
		logError('Abuse report error', error);
		return res.status(500).json({ error: 'Failed to submit report. Please try again.' });
	}
});

module.exports = router;
