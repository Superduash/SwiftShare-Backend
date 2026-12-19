'use strict';

const express = require('express');
const crypto = require('crypto');
const PageView = require('../models/PageView');
const { rateLimitPageView } = require('../middleware/rateLimiter');
const { getClientIp } = require('../utils/helpers');
const { parseUserAgent } = require('../utils/adminAuth');
const { emitToAdminNamespace } = require('../config/socket');
const { logError } = require('../utils/logger');

const router = express.Router();

// Allow raw text or json for sendBeacon
router.use(express.text({ type: ['text/plain', 'application/json'], limit: '2kb' }));

// Known route pattern whitelist
const ALLOWED_ROUTE_PATTERNS = [
	'/',
	'/join',
	'/g/:code',
	'/download/:code',
	'/sender/:code',
	'/expired',
	'/how-it-works',
	'/terms',
	'/privacy',
	'/about',
	'/faq',
	'/security',
	'/send-files-without-signup',
	'/share-files-with-qr-code',
	'/self-destructing-file-sharing',
	'/password-protected-file-transfer',
	'/share-text-and-code-snippets',
	'/airdrop-alternative',
	'/report-abuse',
	'/changelog',
];

// Views work like video views: one person on one page counts once per
// 30 minutes, however often they reload. The in-memory map catches rapid
// repeats cheaply; the database check makes it hold across restarts and
// against scripted repeats that skip the browser's own guard.
const VIEW_WINDOW_MS = 30 * 60 * 1000;
const MAX_RECENT_VIEWS = 20000;
const recentViews = new Map(); // `${viewer}:${route}` -> timestamp

setInterval(() => {
	const cutoff = Date.now() - VIEW_WINDOW_MS;
	for (const [key, timestamp] of recentViews) {
		if (timestamp < cutoff) recentViews.delete(key);
	}
}, 5 * 60 * 1000).unref();

function rememberView(key, now) {
	if (recentViews.size >= MAX_RECENT_VIEWS) {
		recentViews.delete(recentViews.keys().next().value);
	}
	recentViews.set(key, now);
}

async function viewedRecently(route, vid, dayHash, since) {
	const viewer = vid ? { vid } : dayHash ? { dayHash } : null;
	if (!viewer) return false;
	const hit = await PageView.exists({ ...viewer, route, ts: { $gte: since } }).catch(() => null);
	return Boolean(hit);
}

function normalizeRoutePattern(rawRoute) {
	if (!rawRoute || typeof rawRoute !== 'string') return '';
	const clean = rawRoute.split('?')[0].split('#')[0].trim();
	if (!clean || clean === '/') return '/';

	// Map transfer code routes to normalized parameterized forms
	if (/^\/g\/[A-Za-z0-9_-]+/i.test(clean)) return '/g/:code';
	if (/^\/download\/[A-Za-z0-9_-]+/i.test(clean)) return '/download/:code';
	if (/^\/sender\/[A-Za-z0-9_-]+/i.test(clean)) return '/sender/:code';

	const normalized = clean.replace(/\/+$/, '').toLowerCase();
	return ALLOWED_ROUTE_PATTERNS.includes(normalized) ? normalized : '';
}

function extractRefHostname(refUrl, currentHost) {
	if (!refUrl || typeof refUrl !== 'string') return '';
	try {
		const parsed = new URL(refUrl);
		const host = parsed.hostname.toLowerCase();
		if (currentHost && (host === currentHost || host.endsWith(`.${currentHost}`))) {
			return '';
		}
		return host.slice(0, 128);
	} catch {
		return '';
	}
}

function computeDailyHash(salt, ip, ua) {
	if (!salt) return '';
	const today = new Date().toISOString().slice(0, 10);
	return crypto
		.createHash('sha256')
		.update(`${salt}:${today}:${ip}:${ua}`)
		.digest('hex')
		.slice(0, 16);
}

// Throttle live admin visit emits (batch max 1 per second)
let pendingVisits = [];
let visitEmitTimer = null;

function queueVisitEmit(visitData) {
	pendingVisits.push(visitData);
	if (!visitEmitTimer) {
		visitEmitTimer = setTimeout(() => {
			if (pendingVisits.length > 0) {
				const batch = [...pendingVisits];
				pendingVisits = [];
				try {
					emitToAdminNamespace('visits-batch', { count: batch.length, latest: batch[batch.length - 1] });
				} catch (err) {}
			}
			visitEmitTimer = null;
		}, 1000);
		visitEmitTimer.unref?.();
	}
}

/**
 * POST /api/v (and the older /api/analytics/pv): record one page view.
 * The neutral /api/v path isn't caught by ad-blocker rules for "analytics".
 */
router.post(['/', '/pv'], rateLimitPageView, async (req, res) => {
	// Always return 204 fast to keep client beacon/fetch unblocked
	res.status(204).end();

	try {
		let body = req.body;
		if (typeof body === 'string') {
			try {
				body = JSON.parse(body);
			} catch {
				return;
			}
		}

		if (!body || typeof body !== 'object') return;

		const normalizedRoute = normalizeRoutePattern(body.route);
		if (!normalizedRoute) return; // Drop unknown routes

		const sid = String(body.sid || '').slice(0, 64).trim();
		const now = Date.now();

		const ip = getClientIp(req) || '';
		const uaString = req.get('user-agent') || '';
		const { device, browser, os, isBot, botName } = parseUserAgent(uaString);

		const refHost = extractRefHostname(body.ref, req.get('host'));
		const country = typeof body.country === 'string' && /^[A-Za-z]{2}$/.test(body.country.trim())
			? body.country.trim().toUpperCase()
			: '';

		const vid = typeof body.vid === 'string' && /^[0-9a-fA-F-]{36}$/.test(body.vid.trim())
			? body.vid.trim().toLowerCase()
			: '';

		const salt = process.env.ANALYTICS_HASH_SALT || '';
		const dayHash = computeDailyHash(salt, ip, uaString);

		// Same person, same page, within 30 minutes: already counted.
		const viewerKey = `${vid || dayHash || sid}:${normalizedRoute}`;
		const lastSeen = recentViews.get(viewerKey);
		if (lastSeen && now - lastSeen < VIEW_WINDOW_MS) return;
		rememberView(viewerKey, now);
		if (await viewedRecently(normalizedRoute, vid, dayHash, new Date(now - VIEW_WINDOW_MS))) return;

		const utmSource = String(body.utm_source || body.utm?.source || '').slice(0, 64).trim();
		const utmMedium = String(body.utm_medium || body.utm?.medium || '').slice(0, 64).trim();
		const utmCampaign = String(body.utm_campaign || body.utm?.campaign || '').slice(0, 64).trim();

		const doc = {
			ts: new Date(),
			route: normalizedRoute,
			refHost,
			utm: {
				source: utmSource,
				medium: utmMedium,
				campaign: utmCampaign,
			},
			device,
			browser,
			os,
			country,
			vid,
			dayHash,
			sid,
			isBot,
			botName,
		};

		// Fire-and-forget write to Mongo
		PageView.create(doc).catch((err) => {
			logError('Failed to record pageview', err);
		});

		// Queue live notification to admin socket
		if (!isBot) {
			queueVisitEmit({
				route: normalizedRoute,
				device,
				browser,
				country,
				refHost,
				timestamp: doc.ts,
			});
		}
	} catch (err) {
		logError('Analytics ingest error', err);
	}
});

module.exports = router;
