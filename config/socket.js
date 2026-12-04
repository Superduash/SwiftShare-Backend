const { Server } = require("socket.io");
const mongoose = require("mongoose");
const Transfer = require("../models/Transfer");
const crypto = require("crypto");
const { getSubnet, normalizeIp, subnetMatchRegex } = require("../utils/helpers");
const { asToken, asCode } = require("../utils/validate");
const { logEvent, logError } = require("../utils/logger");
const { isMongoReady } = require("./db");

let ioInstance;
const countdownMap = new Map();
const gracePeriodTimers = new Map();
let adminSocketCount = 0;
const isProduction = String(process.env.NODE_ENV || "").toLowerCase() === "production";
const allowAllOrigins = String(process.env.CORS_ALLOW_ALL_ORIGINS || "").toLowerCase() === "true";

// Only well-formed codes ever reach a room name or a query.
function normalizeCode(code) {
	return asCode(code);
}

// A browser tab normally follows one or two transfers. The cap stops a single
// socket from subscribing to thousands of codes to watch other people's events.
const MAX_CODE_ROOMS_PER_SOCKET = 12;
function joinCodeRoom(socket, code) {
	const room = roomName(code);
	if (!room) return false;
	if (socket.rooms.has(room)) return true;
	const joined = Array.from(socket.rooms).filter((r) => r.startsWith("room:"));
	if (joined.length >= MAX_CODE_ROOMS_PER_SOCKET) return false;
	socket.join(room);
	return true;
}

// Simple per-socket rate limit for events that hit the database.
function allowEvent(socket, key, maxPerMinute) {
	const now = Date.now();
	const buckets = socket.data.eventBuckets || (socket.data.eventBuckets = {});
	const bucket = buckets[key];
	if (!bucket || now > bucket.resetAt) {
		buckets[key] = { count: 1, resetAt: now + 60000 };
		return true;
	}
	bucket.count += 1;
	return bucket.count <= maxPerMinute;
}

function hashToken(token) {
	return token ? crypto.createHash("sha256").update(String(token)).digest("hex").slice(0, 32) : "";
}

function roomName(code) {
	const normalizedCode = normalizeCode(code);
	return normalizedCode ? `room:${normalizedCode}` : "";
}

function parseOrigin(origin) {
	try {
		return new URL(origin);
	} catch {
		return null;
	}
}

function normalizeConfiguredOrigin(origin) {
	const trimmed = String(origin || "").trim();
	if (!trimmed) {
		return "";
	}

	if (trimmed === "*") {
		return "*";
	}

	if (/^(https?:\/\/)?\*\./i.test(trimmed)) {
		return trimmed.replace(/\/+$/, "").toLowerCase();
	}

	const withProtocol = /^[a-z]+:\/\//i.test(trimmed)
		? trimmed
		: `https://${trimmed}`;

	return withProtocol.replace(/\/+$/, "").toLowerCase();
}

function getOriginPort(parsed) {
	if (!parsed) {
		return "";
	}

	if (parsed.port) {
		return parsed.port;
	}

	return parsed.protocol === "https:" ? "443" : "80";
}

const ALWAYS_ALLOWED_PLATFORM_SUFFIXES = [
	"netlify.app",
	"onrender.com",
	"vercel.app",
	"pages.dev",
	"web.app",
	"firebaseapp.com",
	"railway.app",
];

function isPlatformDeployOrigin(requestOrigin) {
	const parsed = parseOrigin(requestOrigin);
	if (!parsed) return false;
	const host = String(parsed.hostname || "").toLowerCase();
	if (!host) return false;
	// Only this project's own deploys: a host on a known platform whose first
	// label starts with "swiftshare" (e.g. swiftsharegg.vercel.app, previews).
	for (const suffix of ALWAYS_ALLOWED_PLATFORM_SUFFIXES) {
		if (host.endsWith(`.${suffix}`) && /^swiftshare[a-z0-9-]*$/.test(host.slice(0, -(suffix.length + 1)))) return true;
	}
	return false;
}

function isLoopbackHost(hostname) {
	return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
}

function isPrivateNetworkHost(hostname) {
	if (!hostname) {
		return false;
	}

	if (/^10\./.test(hostname)) {
		return true;
	}

	if (/^192\.168\./.test(hostname)) {
		return true;
	}

	const match172 = /^172\.(\d{1,3})\./.exec(hostname);
	if (match172) {
		const second = Number(match172[1]);
		return Number.isFinite(second) && second >= 16 && second <= 31;
	}

	return false;
}

function isDevOriginAllowed(origin) {
	const parsed = parseOrigin(origin);
	if (!parsed) {
		return false;
	}

	return isLoopbackHost(parsed.hostname) || isPrivateNetworkHost(parsed.hostname);
}

function originsMatch(requestOrigin, configuredOrigin) {
	if (configuredOrigin === "*") {
		return true;
	}

	const wildcardMatch = String(configuredOrigin || "").match(/^(https?:\/\/)?\*\.([^/:]+)$/i);
	if (wildcardMatch) {
		const reqParsed = parseOrigin(requestOrigin);
		if (!reqParsed) {
			return false;
		}

		const requiredProtocol = wildcardMatch[1] ? wildcardMatch[1].toLowerCase() : "";
		if (requiredProtocol && reqParsed.protocol !== requiredProtocol) {
			return false;
		}

		const suffix = String(wildcardMatch[2] || "").toLowerCase();
		const hostname = String(reqParsed.hostname || "").toLowerCase();
		return hostname === suffix || hostname.endsWith(`.${suffix}`);
	}

	const reqParsed = parseOrigin(requestOrigin);
	const cfgParsed = parseOrigin(configuredOrigin);
	if (!reqParsed || !cfgParsed) {
		return normalizeConfiguredOrigin(requestOrigin) === normalizeConfiguredOrigin(configuredOrigin);
	}

	if (reqParsed.protocol !== cfgParsed.protocol) {
		return false;
	}

	if (getOriginPort(reqParsed) !== getOriginPort(cfgParsed)) {
		return false;
	}

	if (reqParsed.hostname === cfgParsed.hostname) {
		return true;
	}

	return isLoopbackHost(reqParsed.hostname) && isLoopbackHost(cfgParsed.hostname);
}

function emitToRoom(code, event, data = {}) {
	const room = roomName(code);
	if (!ioInstance || !room) {
		return;
	}

	ioInstance.to(room).emit(event, data);
}

function emitToSocket(socketId, event, data = {}) {
	if (!ioInstance || typeof socketId !== "string" || !socketId) return false;
	ioInstance.to(socketId).emit(event, data);
	return true;
}

// Room broadcast that skips one socket (used so a burn claimant doesn't receive
// its own "transfer-claimed" wall, without broadcasting the claimant's token).
function emitToRoomExcept(code, exceptSocketId, event, data = {}) {
	const room = roomName(code);
	if (!ioInstance || !room) return;
	const target = exceptSocketId ? ioInstance.to(room).except(exceptSocketId) : ioInstance.to(room);
	target.emit(event, data);
}

function bindSocketToRoom(code, socketId) {
	const room = roomName(code);
	if (!ioInstance || !room || !socketId) {
		return false;
	}

	const socket = ioInstance.sockets.sockets.get(socketId);
	if (!socket) {
		return false;
	}

	socket.join(room);
	return true;
}

// ── Consolidated countdown timer ──────────────────────────
// Frontend handles local countdown display. Backend only needs to:
// 1. Emit a sync tick every 5s (not every 1s) to correct drift
// 2. Emit transfer-expired when a transfer expires
// This reduces socket chatter by 5x at scale.
let consolidatedTimerId = null;
const TICK_INTERVAL_MS = 5000; // 5s — frontend interpolates locally between ticks

function ensureConsolidatedTimer() {
	if (consolidatedTimerId) {
		return;
	}

	consolidatedTimerId = setInterval(() => {
		try {
			if (countdownMap.size === 0) {
				clearInterval(consolidatedTimerId);
				consolidatedTimerId = null;
				return;
			}

			const now = Date.now();
			const expired = [];

			for (const [normalizedCode, entry] of countdownMap) {
				const secondsRemaining = Math.max(0, Math.ceil((entry.endsAt - now) / 1000));

				// Skip emit if value didn't change (only happens under sub-second tick drift),
				// reducing socket chatter without affecting client UX.
				if (entry.lastEmittedSeconds !== secondsRemaining) {
					emitToRoom(normalizedCode, "countdown-tick", { secondsRemaining, serverTime: now });
					entry.lastEmittedSeconds = secondsRemaining;
				}

				if (secondsRemaining <= 0) {
					expired.push(normalizedCode);
				}
			}

			for (const normalizedCode of expired) {
				countdownMap.delete(normalizedCode);
				emitToRoom(normalizedCode, "transfer-expired", { code: normalizedCode });
				if (!isMongoReady()) continue;
				void Transfer.updateOne(
					{ code: normalizedCode },
					{
						$push: {
							activity: {
								$each: [{
									event: "expired",
									device: "System",
									ip: "",
									timestamp: new Date(),
								}],
								// Cap activity log at last 200 entries to prevent unbounded doc growth
								// on chatty transfers (many viewers, many downloads).
								$slice: -200,
							},
						},
					},
				).catch((err) => logError("Failed to record expiry", err, `CODE: ${normalizedCode}`));
				logEvent("Transfer expired", `CODE: ${normalizedCode}`);
			}
		} catch (err) {
			logError("Consolidated timer crashed", err);
		}
	}, TICK_INTERVAL_MS);

	// Don't keep the event loop alive solely for this timer during shutdown.
	if (typeof consolidatedTimerId.unref === "function") {
		consolidatedTimerId.unref();
	}
}

function getCountdownEndsAt(code) {
	const normalizedCode = normalizeCode(code);
	if (!normalizedCode) return null;
	const entry = countdownMap.get(normalizedCode);
	return entry ? entry.endsAt : null;
}

function clearTransferCountdown(code) {
	const normalizedCode = normalizeCode(code);
	if (!normalizedCode) {
		return;
	}

	countdownMap.delete(normalizedCode);

	if (countdownMap.size === 0 && consolidatedTimerId) {
		clearInterval(consolidatedTimerId);
		consolidatedTimerId = null;
	}
}

function scheduleTransferCountdown(code, expiresAt) {
	const normalizedCode = normalizeCode(code);
	if (!normalizedCode || !expiresAt) {
		return;
	}

	const endsAt = new Date(expiresAt).getTime();
	if (!Number.isFinite(endsAt)) {
		return;
	}
	const secondsRemaining = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
	countdownMap.set(normalizedCode, { endsAt, lastEmittedSeconds: secondsRemaining });
	emitToRoom(normalizedCode, "countdown-tick", { secondsRemaining, serverTime: Date.now() });
	ensureConsolidatedTimer();
}

// Same trust model as utils/helpers getClientIp: Cloudflare's CF-Connecting-IP
// (overwritten by Cloudflare, so not spoofable in production) or the TCP peer.
function getSocketIp(socket) {
	const net = require("net");
	try {
		if (String(process.env.TRUST_CF_CONNECTING_IP || "true").toLowerCase() !== "false") {
			const cfIp = normalizeIp(socket?.handshake?.headers?.["cf-connecting-ip"]);
			if (net.isIP(cfIp)) return cfIp;
		}
		const peer = normalizeIp(socket?.handshake?.address);
		return net.isIP(peer) ? peer : "";
	} catch (_) {
		return "";
	}
}

async function emitNearbyDevices(socket) {
	try {
		if (!isMongoReady()) {
			socket.emit("nearby-devices", { devices: [] });
			return;
		}

		const subnet = socket.data?.subnet;
		const clientIp = socket.data?.clientIp;

		// If no valid subnet, return empty list
		if (!subnet) {
			socket.emit("nearby-devices", { devices: [] });
			return;
		}

		const now = new Date();
		const subnetRoom = `subnet:${subnet}`;
		const sockets = ioInstance ? await ioInstance.in(subnetRoom).fetchSockets() : [];
		const socketIdArray = Array.isArray(sockets) ? sockets.map((s) => s.id).filter(Boolean) : [];

		const query = {
			isDeleted: false,
			expiresAt: { $gt: now },
			passwordProtected: { $ne: true },
			nearbyVisible: { $ne: false },
		};

		const subnetOr = [{ networkKey: subnet }];
		const legacyRegex = subnetMatchRegex(subnet);
		if (legacyRegex) subnetOr.push({ networkKey: { $in: ["", null] }, senderIp: { $regex: legacyRegex } });
		if (clientIp) subnetOr.push({ senderIp: clientIp });
		if (socketIdArray.length > 0) {
			subnetOr.push({ senderSocketId: { $in: socketIdArray } });
		}
		query.$or = subnetOr;

		const candidates = await Transfer.find(query)
			.select("code fileCount files totalSize ai.category senderDeviceName expiresAt createdAt senderSocketId passwordProtected nearbyVisible")
			.sort({ createdAt: -1 })
			.limit(30)
			.lean();

		// Map to device info and filter self socket if socketId matches
		const devices = candidates
			.map((transfer) => {
				const primaryFile = transfer.files?.[0]?.originalName || "";
				const title = transfer.files?.length > 1
					? `${primaryFile || 'Files'} (+${transfer.files.length - 1} more)`
					: (primaryFile || transfer.code);
				return {
					code: transfer.code,
					filename: title,
					title,
					files: (transfer.files || []).map((f) => ({
						name: f.originalName,
						size: f.size,
						type: f.mimeType,
						icon: f.icon,
					})),
					fileCount: Number(transfer.fileCount || transfer.files?.length || 0),
					totalSize: Number(transfer.totalSize || 0),
					category: transfer.ai?.category || "Other",
					deviceName: transfer.senderDeviceName || "Unknown Device",
					expiresAt: transfer.expiresAt,
					createdAt: transfer.createdAt,
					// Socket ids are never sent to other clients.
					socketId: "",
					nearbyVisible: transfer.nearbyVisible !== false,
					_own: String(transfer.senderSocketId || "") === socket.id,
				};
			})
			.filter((device) => !device._own)
			.map(({ _own, ...device }) => device);

		socket.emit("nearby-devices", { devices });
	} catch (error) {
		logError("Failed to emit nearby devices", error, `SOCKET: ${socket.id}`);
		socket.emit("nearby-devices", { devices: [] });
	}
}

function initSocket(server) {
	const allowedFrontendOrigins = `${String(process.env.FRONTEND_URL || "")},${String(process.env.CORS_EXTRA_ORIGINS || "")}`
		.split(",")
		.map((origin) => normalizeConfiguredOrigin(origin))
		.filter(Boolean);

	ioInstance = new Server(server, {
		// Mobile-optimized timeouts: Wait 2 minutes before assuming mobile dropped
		// Send pings less frequently to save mobile battery and reduce load
		pingInterval: 30000,  // 30s (was 25s)
		pingTimeout: 120000,  // 120s / 2 minutes (was 60s) - tolerates screen lock, WiFi<->data handoff
		connectTimeout: 45000, // 45s - give mobile more time to establish connection
		// Match the express body limit. Sockets carry only small JSON events.
		maxHttpBufferSize: 1e6,
		// Security: Prevent WebSocket transport downgrade attacks
		// Note: websocket first, polling fallback for mobile networks
		transports: ["websocket", "polling"],
		allowUpgrades: true,
		// Security: Limit connection attempts
		perMessageDeflate: false,
		httpCompression: false,
		cors: {
			origin: (origin, callback) => {
				if (!origin) return callback(null, true);
				const allowAll = String(process.env.CORS_ALLOW_ALL_ORIGINS || "").toLowerCase() === "true";
				if (allowAll) return callback(null, true);
				if (isDevOriginAllowed(origin)) return callback(null, true);
				if (isPlatformDeployOrigin(origin)) return callback(null, true);
				if (allowedFrontendOrigins.length > 0 && allowedFrontendOrigins.some((o) => originsMatch(origin, o))) return callback(null, true);
				logEvent("Blocked Socket CORS origin", `ORIGIN: ${origin}`);
				return callback(null, false);
			},
			methods: ["GET", "POST"],
			credentials: false,
		},
	});

	// Security: Track connection attempts per IP (optimized)
	const connectionAttempts = new Map();
	const MAX_CONNECTIONS_PER_IP = 10;
	const CONNECTION_WINDOW_MS = 60 * 1000; // 1 minute
	const MAX_CONNECTION_ENTRIES = 5000; // Prevent memory bloat

	ioInstance.use((socket, next) => {
		try {
			const ip = getSocketIp(socket);
			const now = Date.now();
			const attempts = connectionAttempts.get(ip);

			if (!attempts) {
				// Prevent memory bloat
				if (connectionAttempts.size > MAX_CONNECTION_ENTRIES) {
					// Quick cleanup: remove first 1000 expired entries
					let cleaned = 0;
					for (const [key, val] of connectionAttempts) {
						if (now > val.resetAt) {
							connectionAttempts.delete(key);
							if (++cleaned >= 1000) break;
						}
					}
				}
				connectionAttempts.set(ip, { count: 1, resetAt: now + CONNECTION_WINDOW_MS });
				return next();
			}

			if (now > attempts.resetAt) {
				attempts.count = 1;
				attempts.resetAt = now + CONNECTION_WINDOW_MS;
				return next();
			}

			if (attempts.count >= MAX_CONNECTIONS_PER_IP) {
				logEvent("Socket connection rate limit", `IP: ${ip}`);
				return next(new Error("Too many connection attempts"));
			}

			attempts.count++;
			next();
		} catch (err) {
			logError("Socket connection middleware error", err);
			next();
		}
	});

	// Cleanup old connection attempts every 10 minutes (less frequent)
	setInterval(() => {
		try {
			const now = Date.now();
			const toDelete = [];
			for (const [ip, attempts] of connectionAttempts) {
				if (now > attempts.resetAt) {
					toDelete.push(ip);
				}
			}
			for (const ip of toDelete) {
				connectionAttempts.delete(ip);
			}
		} catch (err) {
			logError("Connection attempts cleanup crashed", err);
		}
	}, 10 * 60 * 1000).unref(); // unref to not block process exit

	// Periodic cleanup of stale socket IDs from database (every 5 minutes)
	// This catches any socket IDs that weren't cleaned up during disconnect
	setInterval(async () => {
		if (!ioInstance || !isMongoReady()) return;

		try {
			const connectedSockets = new Set(Array.from(ioInstance.sockets.sockets.keys()));

			const now = new Date();
			// Find all transfers with socket IDs
			const transfers = await Transfer.find(
				{
					senderSocketId: { $exists: true, $ne: "" },
					isDeleted: false,
					expiresAt: { $gt: now },
				},
				{ code: 1, senderSocketId: 1 }
			).lean();

			// Identify stale socket IDs
			const staleTransfers = transfers.filter(t => !connectedSockets.has(t.senderSocketId));

			if (staleTransfers.length > 0) {
				// Bulk update to clear stale socket IDs
				const staleCodes = staleTransfers.map(t => t.code);
				await Transfer.updateMany(
					{ code: { $in: staleCodes } },
					{ $set: { senderSocketId: "" } }
				);

				logEvent("Stale socket cleanup", `CLEARED: ${staleTransfers.length} stale socket IDs`);
			}
		} catch (error) {
			logError("Failed to clean up stale sockets", error);
		}
	}, 5 * 60 * 1000).unref(); // unref to not block process exit

	// Admin namespace with token authentication
	const adminNamespace = ioInstance.of("/admin");
	let onlineCountTimer = null;

	adminNamespace.use(async (socket, next) => {
		try {
			const token = socket.handshake.auth?.token;
			if (!token) {
				return next(new Error("Authentication required"));
			}
			const { verifyAdminToken, isAdminEnabled } = require("../utils/adminAuth");
			if (!isAdminEnabled()) {
				return next(new Error("Admin panel disabled"));
			}
			const payload = verifyAdminToken(token);
			if (!payload) {
				return next(new Error("Invalid or expired admin token"));
			}
			const AdminSession = require("../models/AdminSession");
			const session = await AdminSession.findOne({ jti: payload.jti }).lean();
			if (!session) {
				return next(new Error("Admin session revoked"));
			}
			socket.admin = { username: payload.username, jti: payload.jti };
			next();
		} catch (err) {
			next(new Error("Authentication failed"));
		}
	});

	adminNamespace.on("connection", (socket) => {
		adminSocketCount++;
		socket.emit("online-count", { count: getSocketConnectedCount() });

		if (!onlineCountTimer) {
			onlineCountTimer = setInterval(() => {
				if (adminSocketCount > 0) {
					adminNamespace.emit("online-count", { count: getSocketConnectedCount() });
				} else {
					clearInterval(onlineCountTimer);
					onlineCountTimer = null;
				}
			}, 5000);
			onlineCountTimer.unref?.();
		}

		socket.on("disconnect", () => {
			adminSocketCount = Math.max(0, adminSocketCount - 1);
		});
	});

	ioInstance.on("connection", (socket) => {
		// Store client IP and subnet for this connection
		const clientIp = getSocketIp(socket);
		const subnet = getSubnet(clientIp);
		socket.data.clientIp = clientIp;
		socket.data.subnet = subnet || null;

		// Auto-join subnet room if valid subnet exists
		if (subnet) {
			socket.join(`subnet:${subnet}`);
			logEvent("Socket connected", `SOCKET: ${socket.id}`, `IP: ${clientIp}`, `SUBNET: ${subnet}`);
		}

		// Suppress ECONNRESET/EPIPE errors from abrupt client disconnects —
		// these are normal on mobile networks and don't indicate a bug.
		socket.on("error", (err) => {
			if (err?.code !== "ECONNRESET" && err?.code !== "EPIPE" && err?.code !== "ERR_STREAM_DESTROYED") {
				logError("Socket error", err, `SOCKET: ${socket.id}`);
			}
		});

		// Helper: invoke ack only if it's a valid function. socket.io clients may
		// or may not pass an ack — we never want to throw because of a missing one.
		const safeAck = (ack, payload) => {
			if (typeof ack === "function") {
				try { ack(payload); } catch { /* client-side ack errors are non-fatal */ }
			}
		};

		socket.on("join-room", ({ code } = {}, ack) => {
			const normalizedCode = normalizeCode(code);
			if (!normalizedCode) {
				safeAck(ack, { ok: false, error: "invalid_code" });
				return;
			}

			if (!joinCodeRoom(socket, normalizedCode)) {
				safeAck(ack, { ok: false, error: "too_many_rooms" });
				return;
			}
			safeAck(ack, { ok: true, code: normalizedCode });
		});

		socket.on("leave-room", ({ code } = {}, ack) => {
			const normalizedCode = normalizeCode(code);
			if (!normalizedCode) {
				safeAck(ack, { ok: false, error: "invalid_code" });
				return;
			}

			socket.leave(roomName(normalizedCode));
			safeAck(ack, { ok: true, code: normalizedCode });
		});

		socket.on("rejoin-room", async ({ code } = {}, ack) => {
			const normalizedCode = normalizeCode(code);
			if (!normalizedCode) {
				safeAck(ack, { ok: false, error: "invalid_code" });
				return;
			}
			if (!allowEvent(socket, "rejoin", 30) || !joinCodeRoom(socket, normalizedCode)) {
				safeAck(ack, { ok: false, error: "rate_limited" });
				return;
			}

			// Fast path: if the countdown is already in memory (typical hot transfer),
			// skip the Mongo round trip. Saves ~30-100ms on every reconnect across
			// flaky mobile networks where reconnects are frequent.
			const cachedEndsAt = getCountdownEndsAt(normalizedCode);
			if (cachedEndsAt) {
				const secondsRemaining = Math.max(0, Math.ceil((cachedEndsAt - Date.now()) / 1000));
				socket.emit("countdown-tick", { secondsRemaining, serverTime: Date.now() });
				safeAck(ack, { ok: true, code: normalizedCode, secondsRemaining });
				return;
			}

			// Cold path: DB lookup. Only happens on rejoin after server restart or
			// for transfers whose timer was never scheduled.
			try {
				const transfer = await Transfer.findOne(
					{ code: normalizedCode, isDeleted: false },
					{ expiresAt: 1, isDeleted: 1 },
				).lean();
				if (!transfer || transfer.isDeleted || !transfer.expiresAt) {
					safeAck(ack, { ok: true, code: normalizedCode, secondsRemaining: 0 });
					return;
				}

				const secondsRemaining = Math.max(
					0,
					Math.ceil((new Date(transfer.expiresAt).getTime() - Date.now()) / 1000),
				);

				socket.emit("countdown-tick", { secondsRemaining, serverTime: Date.now() });
				safeAck(ack, { ok: true, code: normalizedCode, secondsRemaining });
			} catch (error) {
				logError("Failed to rejoin room", error, `CODE: ${normalizedCode}`);
				safeAck(ack, { ok: false, error: "lookup_failed" });
			}
		});

		socket.on("register-sender", async ({ code, ownershipToken: rawOwnershipToken } = {}, ack) => {
			const normalizedCode = normalizeCode(code);
			const ownershipToken = asToken(rawOwnershipToken);
			if (!normalizedCode || !ownershipToken || !allowEvent(socket, "register", 30)) {
				safeAck(ack, { ok: false, error: "invalid_code_or_token" });
				return;
			}

			try {
				const updateResult = await Transfer.updateOne(
					{ code: normalizedCode, isDeleted: false, ownershipToken },
					{ $set: { senderSocketId: socket.id } },
				);
				if (updateResult.matchedCount === 0) {
					safeAck(ack, { ok: false, error: "unauthorized" });
					return;
				}
				joinCodeRoom(socket, normalizedCode);
				safeAck(ack, { ok: true, code: normalizedCode, socketId: socket.id });
			} catch (error) {
				logError("Failed to register sender socket", error, `CODE: ${normalizedCode}`);
				safeAck(ack, { ok: false, error: "register_failed" });
			}
		});

		socket.on("register-claimant", async ({ code, claimantToken: rawClaimantToken } = {}, ack) => {
			const normalizedCode = normalizeCode(code);
			const claimantToken = asToken(rawClaimantToken);
			if (!normalizedCode || !claimantToken || !allowEvent(socket, "register", 30)) {
				safeAck(ack, { ok: false, error: "invalid_code_or_token" });
				return;
			}

			if (!joinCodeRoom(socket, normalizedCode)) {
				safeAck(ack, { ok: false, error: "too_many_rooms" });
				return;
			}

			try {
				// We update it if it exists and matches, but we don't block if it hasn't been claimed yet.
				// This allows the socket to register its intended token before the actual download claim occurs.
				const result = await Transfer.updateOne(
					{
						code: normalizedCode,
						isDeleted: false,
						$or: [
							{ claimantToken: claimantToken },
							{ claimantToken: "" },
							{ claimantToken: null },
							{ claimantToken: { $exists: false } }
						]
					},
					{ $set: { claimantSocketId: socket.id } },
				);

				// If it wasn't matched, it means either the transfer doesn't exist 
				// or it's claimed by a different token.
				if (result.matchedCount === 0) {
					const exists = await Transfer.exists({ code: normalizedCode, isDeleted: false });
					if (exists) {
						// It exists but is claimed by someone else
						safeAck(ack, { ok: false, error: "already_claimed" });
						return;
					}
				}

				socket.data.claimantCode = normalizedCode;
				socket.data.claimantToken = claimantToken;

				logEvent("Claimant registered socket", `CODE: ${normalizedCode}`, `SOCKET: ${socket.id}`);

				// Cancel any existing grace period destruction timer
				if (gracePeriodTimers.has(normalizedCode)) {
					clearTimeout(gracePeriodTimers.get(normalizedCode));
					gracePeriodTimers.delete(normalizedCode);
					logEvent("Claimant socket reconnected, cancelled grace period", `CODE: ${normalizedCode}`);
				}

				safeAck(ack, { ok: true, code: normalizedCode, socketId: socket.id });
			} catch (error) {
				logError("Failed to register claimant socket", error, `CODE: ${normalizedCode}`);
				safeAck(ack, { ok: false, error: "register_failed" });
			}
		});

		socket.on("nearby-ping", async ({ code, force } = {}) => {
			const normalizedCode = normalizeCode(code);
			if (normalizedCode) {
				joinCodeRoom(socket, normalizedCode);
			}

			// Always respond with pong first
			socket.emit("nearby-pong", {
				timestamp: Date.now(),
				socketId: socket.id,
				code: normalizedCode || null,
			});

			// Short debounce so manual refreshes always respond promptly
			const now = Date.now();
			const lastQuery = socket.data.lastNearbyQuery || 0;
			// "force" (manual refresh) shortens the debounce but never removes it.
			if (now - lastQuery < (force ? 1000 : 1500)) {
				return;
			}
			socket.data.lastNearbyQuery = now;

			// Then emit nearby devices
			try {
				await emitNearbyDevices(socket);
			} catch (error) {
				logError("Failed to emit nearby devices", error, `SOCKET: ${socket.id}`);
				socket.emit("nearby-devices", { devices: [] });
			}
		});

		socket.on("push-transfer-offer", async ({ targetSocketId, code, filename } = {}) => {
			const safeTargetSocketId = String(targetSocketId || "").trim();
			const safeCode = normalizeCode(code);
			if (!safeTargetSocketId || !safeCode || safeTargetSocketId === socket.id) {
				return;
			}

			// Validate subnet
			const targetSockets = await ioInstance.in(safeTargetSocketId).fetchSockets();
			if (!targetSockets || targetSockets.length === 0) return;
			const targetSocket = targetSockets[0];

			if (!socket.data.subnet || targetSocket.data.subnet !== socket.data.subnet) {
				logEvent("Blocked cross-subnet transfer push", `FROM_IP: ${socket.data.ip}`, `TO_IP: ${targetSocket.data.ip}`);
				return;
			}

			ioInstance.to(safeTargetSocketId).emit("receive-transfer-offer", {
				code: safeCode,
				filename: String(filename || "file").slice(0, 180),
				senderId: socket.id,
			});
		});

		socket.on("disconnect", async (reason) => {
			try {
				// Clear sender socket ID for all transfers owned by this socket
				await Transfer.updateMany(
					{ senderSocketId: socket.id },
					{ $set: { senderSocketId: "" } },
				);

				// Handle claimant grace period
				if (socket.data.claimantCode && socket.data.claimantToken) {
					const cCode = socket.data.claimantCode;
					const cToken = socket.data.claimantToken;

					const timer = setTimeout(async () => {
						gracePeriodTimers.delete(cCode);

						// Only a burn transfer that this claimant actually claimed gets burned.
						const transfer = await Transfer.findOne({
							code: cCode,
							isDeleted: false,
							burnAfterDownload: true,
							claimantToken: cToken,
						}).lean();
						if (transfer) {
							await Transfer.updateOne(
								{ _id: transfer._id, isDeleted: false },
								{
									$set: { isDeleted: true, burnFinalizedAt: new Date() },
									$unset: { passwordHash: "", "files.$[].inlineContent": "", ownershipToken: "", qrDataUri: "" },
								},
							);
							try {
								const { deleteFilesFromR2 } = require("../services/fileManager");
								await deleteFilesFromR2(transfer.files || []);
							} catch (deleteError) {
								logError("Grace-period burn: R2 delete failed", deleteError, `CODE: ${cCode}`);
							}
							emitToRoom(cCode, "transfer-deleted", { reason: "burn" });
							logEvent("Burn transfer finalized after grace period", `CODE: ${cCode}`);
						}
					}, 15000); // 15 seconds grace period

					gracePeriodTimers.set(cCode, timer);
					logEvent("Claimant socket disconnected, started grace period", `CODE: ${cCode}`);
				}

				logEvent("Socket disconnected", `SOCKET: ${socket.id}`, `REASON: ${reason}`);
			} catch (error) {
				// Only log non-operational errors (ECONNRESET is expected on mobile)
				if (error?.code !== 'ECONNRESET' && error?.code !== 'EPIPE') {
					logError("Failed to clean up socket on disconnect", error);
				}
			}
		});
	});

	return ioInstance;
}

function getIo() {
	return ioInstance;
}

// Broadcast to all sockets on same subnet that a new transfer is available
async function broadcastNewTransferToSubnet(transferCode, senderIp, transferData) {
	if (!ioInstance) return;

	const subnet = getSubnet(senderIp);
	if (!subnet) return;

	try {
		let deviceInfo = null;
		if (transferData && transferData.code) {
			if (transferData.passwordProtected || transferData.nearbyVisible === false) return;
			const primaryFile = transferData.files?.[0]?.name || transferData.files?.[0]?.originalName || "";
			const title = transferData.files?.length > 1
				? `${primaryFile || 'Files'} (+${transferData.files.length - 1} more)`
				: (primaryFile || transferData.code);
			deviceInfo = {
				code: transferData.code,
				filename: title,
				title,
				files: transferData.files || [],
				fileCount: Number(transferData.files?.length || transferData.fileCount || 0),
				totalSize: Number(transferData.totalSize || 0),
				category: transferData.category || "Other",
				deviceName: transferData.senderDeviceName || "Unknown Device",
				expiresAt: transferData.expiresAt,
				socketId: "",
				nearbyVisible: true,
			};
		} else {
			const transfer = await Transfer.findOne({ code: transferCode, isDeleted: false })
				.select("code fileCount files totalSize ai.category senderDeviceName expiresAt senderSocketId senderIp passwordProtected nearbyVisible")
				.lean();

			if (!transfer || transfer.passwordProtected || transfer.nearbyVisible === false) return;

			const primaryFile = transfer.files?.[0]?.originalName || "";
			const title = transfer.files?.length > 1
				? `${primaryFile || 'Files'} (+${transfer.files.length - 1} more)`
				: (primaryFile || transfer.code);
			deviceInfo = {
				code: transfer.code,
				filename: title,
				title,
				files: (transfer.files || []).map((f) => ({
					name: f.originalName,
					size: f.size,
					type: f.mimeType,
					icon: f.icon,
				})),
				fileCount: Number(transfer.fileCount || transfer.files?.length || 0),
				totalSize: Number(transfer.totalSize || 0),
				category: transfer.ai?.category || "Other",
				deviceName: transfer.senderDeviceName || "Unknown Device",
				expiresAt: transfer.expiresAt,
				socketId: "",
				nearbyVisible: true,
			};
			deviceInfo._senderSocketId = String(transfer.senderSocketId || "");
		}

		if (!deviceInfo) return;

		const senderSocketId = deviceInfo._senderSocketId || String(transferData?.senderSocketId || "");
		delete deviceInfo._senderSocketId;
		const subnetRoom = `subnet:${subnet}`;
		const target = senderSocketId ? ioInstance.to(subnetRoom).except(senderSocketId) : ioInstance.to(subnetRoom);
		target.emit("nearby-device-added", { device: deviceInfo });

		logEvent("Broadcast new transfer", `CODE: ${transferCode}`, `SUBNET: ${subnet}`, `ROOM: ${subnetRoom}`);
	} catch (error) {
		logError("Failed to broadcast new transfer", error, `CODE: ${transferCode}`);
	}
}

function getSocketConnectedCount() {
	try {
		const total = ioInstance?.engine?.clientsCount || 0;
		return Math.max(0, total - adminSocketCount);
	} catch {
		return 0;
	}
}

function emitToAdminNamespace(event, data) {
	try {
		if (ioInstance) {
			ioInstance.of("/admin").emit(event, data);
		}
	} catch (err) {
		// Non-blocking fail-safe
	}
}

module.exports = {
	initSocket,
	emitToRoom,
	emitToSocket,
	emitToRoomExcept,
	hashToken,
	scheduleTransferCountdown,
	clearTransferCountdown,
	bindSocketToRoom,
	getIo,
	broadcastNewTransferToSubnet,
	getSocketConnectedCount,
	emitToAdminNamespace,
};

