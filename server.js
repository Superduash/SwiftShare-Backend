require("./instrument");
require("dotenv").config({ quiet: true });

const http = require("http");
const crypto = require("crypto");
const Sentry = require("@sentry/node");
const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const helmet = require("helmet");
const morgan = require("morgan");
const compression = require("compression");
const { validateEnvOrExit } = require("./utils/validateEnv");
const { createTimingMiddleware, getPerformanceSnapshot } = require("./utils/performance");
const { getCacheStats } = require("./utils/cache");

validateEnvOrExit();

const { connectDB, isMongoReady } = require("./config/db");
const { checkRedisConnection } = require("./config/redis");
const { checkR2Connection } = require("./config/r2");
const { initSocket, scheduleTransferCountdown } = require("./config/socket");
const Transfer = require("./models/Transfer");
const uploadRoutes = require("./routes/upload");
const fileRoutes = require("./routes/file");
const downloadRoutes = require("./routes/download");
const transferRoutes = require("./routes/transfer");
const nearbyRoutes = require("./routes/nearby");
const statsRoutes = require("./routes/stats");
const textRoutes = require("./routes/text");
const adminRoutes = require("./routes/admin");
const analyticsRoutes = require("./routes/analytics");
const { startCleanupJob } = require("./services/cleanupService");
const { errorHandler } = require("./middleware/errorHandler");
const { rateLimitClientError } = require("./middleware/rateLimiter");
const { ERROR_CODES, buildErrorResponse } = require("./utils/constants");
const { logSuccess, logEvent, logWarn, logError } = require("./utils/logger");
const { version } = require("./package.json");

const app = express();
const server = http.createServer(app);
const isProduction = String(process.env.NODE_ENV || "").toLowerCase() === "production";
const allowAllOrigins = String(process.env.CORS_ALLOW_ALL_ORIGINS || "").toLowerCase() === "true";
const HEALTH_CACHE_TTL_MS = Number(process.env.HEALTH_CACHE_TTL_MS) > 0 ? Number(process.env.HEALTH_CACHE_TTL_MS) : 15_000;
const HEALTH_CHECK_TIMEOUT_MS = Number(process.env.HEALTH_CHECK_TIMEOUT_MS) > 0 ? Number(process.env.HEALTH_CHECK_TIMEOUT_MS) : 4_000;

let healthCache = { expiresAt: 0, payload: null };



function normalizeConfiguredOrigin(origin) {
	const trimmed = String(origin || "").trim();
	if (!trimmed) return "";
	if (trimmed === "*") return "*";
	if (/^(https?:\/\/)?\*\./i.test(trimmed)) return trimmed.replace(/\/+$/, "").toLowerCase();
	const withProtocol = /^[a-z]+:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
	return withProtocol.replace(/\/+$/, "").toLowerCase();
}

function parseOrigin(origin) {
	try { return new URL(origin); } catch { return null; }
}

function getOriginPort(parsed) {
	if (!parsed) return "";
	if (parsed.port) return parsed.port;
	return parsed.protocol === "https:" ? "443" : "80";
}

function isLoopbackHost(hostname) {
	return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

function isPrivateNetworkHost(hostname) {
	if (!hostname) return false;
	if (/^10\./.test(hostname)) return true;
	if (/^192\.168\./.test(hostname)) return true;
	const match172 = /^172\.(\d{1,3})\./.exec(hostname);
	if (match172) {
		const second = Number(match172[1]);
		return Number.isFinite(second) && second >= 16 && second <= 31;
	}
	return false;
}

function isDevOriginAllowed(origin) {
	const parsed = parseOrigin(origin);
	if (!parsed) return false;
	return isLoopbackHost(parsed.hostname) || isPrivateNetworkHost(parsed.hostname);
}

function originsMatch(requestOrigin, configuredOrigin) {
	if (configuredOrigin === "*") return true;
	const wildcardMatch = String(configuredOrigin || "").match(/^(https?:\/\/)?\*\.([^/:]+)$/i);
	if (wildcardMatch) {
		const reqParsed = parseOrigin(requestOrigin);
		if (!reqParsed) return false;
		const requiredProtocol = wildcardMatch[1] ? wildcardMatch[1].toLowerCase().replace("//", "") : "";
		if (requiredProtocol && reqParsed.protocol !== requiredProtocol) return false;
		const suffix = String(wildcardMatch[2] || "").toLowerCase();
		const hostname = String(reqParsed.hostname || "").toLowerCase();
		return hostname === suffix || hostname.endsWith(`.${suffix}`);
	}
	const reqParsed = parseOrigin(requestOrigin);
	const cfgParsed = parseOrigin(configuredOrigin);
	if (!reqParsed || !cfgParsed) return normalizeConfiguredOrigin(requestOrigin) === normalizeConfiguredOrigin(configuredOrigin);
	if (reqParsed.protocol !== cfgParsed.protocol) return false;
	if (getOriginPort(reqParsed) !== getOriginPort(cfgParsed)) return false;
	if (reqParsed.hostname === cfgParsed.hostname) return true;
	return isLoopbackHost(reqParsed.hostname) && isLoopbackHost(cfgParsed.hostname);
}

function getAllowedFrontendOrigins() {
	const rawConfigured = [
		process.env.CORS_ORIGINS,
		process.env.CORS_ORIGIN,
		process.env.FRONTEND_URL,
		process.env.CORS_EXTRA_ORIGINS,
	]
		.filter(Boolean)
		.join(",");

	const defaults = [
		"https://swiftsharegg.vercel.app",
		"http://localhost:3000",
		"http://localhost:5173",
	];

	const combined = `${defaults.join(",")},${rawConfigured}`;
	return Array.from(
		new Set(
			combined
				.split(",")
				.map((o) => normalizeConfiguredOrigin(o))
				.filter(Boolean)
		)
	);
}

const allowedFrontendOrigins = getAllowedFrontendOrigins();

// subdomains of hosting platforms are always allowed.
const ALWAYS_ALLOWED_PLATFORM_SUFFIXES = [
	"netlify.app",
	"onrender.com",
	"vercel.app",
	"pages.dev",
	"web.app",
	"firebaseapp.com",
	"railway.app",
];

function hostnameOf(origin) {
	const parsed = parseOrigin(origin);
	return parsed ? String(parsed.hostname || "").toLowerCase() : "";
}

function isPlatformDeployOrigin(requestOrigin) {
	const host = hostnameOf(requestOrigin);
	if (!host) return false;
	// Only this project's own deploys: a host on a known platform whose first
	// label starts with "swiftshare" (e.g. swiftsharegg.vercel.app, previews).
	for (const suffix of ALWAYS_ALLOWED_PLATFORM_SUFFIXES) {
		if (host.endsWith(`.${suffix}`) && /^swiftshare[a-z0-9-]*$/.test(host.slice(0, -(suffix.length + 1)))) return true;
	}
	return false;
}

function isOriginAllowed(origin) {
	if (!origin) return true;
	const allowAll = String(process.env.CORS_ALLOW_ALL_ORIGINS || "").toLowerCase() === "true";
	if (allowAll) return true;
	const isProd = String(process.env.NODE_ENV || "").toLowerCase() === "production";
	if (!isProd && isDevOriginAllowed(origin)) return true;
	if (isPlatformDeployOrigin(origin)) return true;
	// Match Vercel previews like https://swiftshare-*.vercel.app
	const host = hostnameOf(origin);
	if (/^swiftshare.*\.vercel\.app$/i.test(host)) return true;
	const allowedOrigins = getAllowedFrontendOrigins();
	if (allowedOrigins.length > 0 && allowedOrigins.some((o) => originsMatch(origin, o))) return true;
	return false;
}

function corsOrigin(origin, callback) {
	if (isOriginAllowed(origin)) {
		return callback(null, true);
	}
	logEvent("Blocked HTTP CORS origin", `ORIGIN: ${origin}`);
	return callback(null, false);
}

const corsMiddleware = cors({
	origin: corsOrigin,
	credentials: false,
	methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'HEAD', 'PATCH'],
	optionsSuccessStatus: 204,
	maxAge: 86400,
	allowedHeaders: [
		'Content-Type',
		'Authorization',
		'X-Requested-With',
		'Range',
		'x-transfer-password',
		'X-Transfer-Password',
		'x-ownership-token',
		'X-Ownership-Token',
		'x-claimant-token',
		'X-Claimant-Token',
		'x-sender-socket-id',
		'X-Sender-Socket-Id',
		'x-request-id',
		'X-Request-ID',
		'Accept',
		'Origin',
		'Cache-Control',
		'X-No-Compression'
	],
	exposedHeaders: ['Content-Range', 'Content-Length', 'Accept-Ranges', 'X-Request-ID'],
});

app.set("trust proxy", 1);

// Register CORS middleware FIRST before any compression, body parsers, timeouts, or routes
app.use(corsMiddleware);

app.use(compression({
	threshold: 1024,
	level: 6,
	filter: (req, res) => {
		if (req.headers["x-no-compression"]) return false;
		// Uploads are multipart file data — already compressed, skip entirely
		if (req.path === '/api/upload' && req.method === 'POST') return false;
		const ct = String(res.getHeader("Content-Type") || "");
		if (/^(application\/octet-stream|audio\/|video\/|image\/|application\/zip)/i.test(ct)) return false;
		return compression.filter(req, res);
	},
}));

// Set request ID for trace correlation.
app.use((req, res, next) => {
	req.requestId = crypto.randomUUID();
	res.setHeader("X-Request-ID", req.requestId);
	next();
});

app.use(helmet({
	crossOriginResourcePolicy: { policy: "cross-origin" },
	crossOriginEmbedderPolicy: false,
	hsts: isProduction ? { maxAge: 31536000, includeSubDomains: true, preload: false } : false,
	frameguard: { action: "deny" },
	referrerPolicy: { policy: "no-referrer" },
	contentSecurityPolicy: isProduction ? {
		directives: {
			defaultSrc: ["'self'"],
			scriptSrc: ["'self'"],
			styleSrc: ["'self'", "'unsafe-inline'"],
			imgSrc: ["'self'", "data:", "https:"],
			connectSrc: [
				"'self'",
				...(process.env.VITE_API_URL ? [process.env.VITE_API_URL] : []),
				"https://*.railway.app",
				"wss://*.railway.app",
				"https://*.onrender.com",
				"wss://*.onrender.com",
				"https://*.vercel.app",
			],
			fontSrc: ["'self'", "https://fonts.gstatic.com"],
			objectSrc: ["'none'"],
			mediaSrc: ["'self'"],
			frameSrc: ["'none'"],
		},
	} : false,
	noSniff: true,
	dnsPrefetchControl: { allow: false },
	hidePoweredBy: true,
	ieNoOpen: true,
	xssFilter: true,
}));

app.use(morgan((tokens, req, res) => {
	const url = (req.originalUrl || "").split("?")[0];
	return [tokens.method(req, res), url, tokens.status(req, res), tokens["response-time"](req, res), "ms"].join(" ");
}, {
	skip: (req, res) => {
		if ((req.path === '/api/health' || req.path === '/api/ping') && res.statusCode === 200) return true;
		// Skip logging for streaming upload requests — completion is logged by the route handler
		if (req.path === '/api/upload' && req.method === 'POST') return true;
		return false;
	}
}));

app.use((req, res, next) => {
	// Upload and download routes use streaming (Busboy) and don't need JSON
	// body parsing. Skipping it avoids a stall where Express tries to parse
	// a multipart body as JSON before Busboy can consume the stream.
	if (/^\/api\/(upload|download)/i.test(req.path)) return next();
	express.json({ limit: "1mb" })(req, res, next);
});

// Route timeout config.
app.use((req, res, next) => {
	const isUploadOrDownload = /^\/(api\/(upload|download))/i.test(req.path);
	const defaultUploadTimeoutMs = process.env.RENDER ? 600000 : 600000;
	const defaultRequestTimeoutMs = process.env.RENDER ? 90000 : 60000;
	const uploadTimeoutMs = Number(process.env.UPLOAD_REQUEST_TIMEOUT_MS) > 0
		? Number(process.env.UPLOAD_REQUEST_TIMEOUT_MS)
		: defaultUploadTimeoutMs;
	const requestTimeoutMs = Number(process.env.REQUEST_TIMEOUT_MS) > 0
		? Number(process.env.REQUEST_TIMEOUT_MS)
		: defaultRequestTimeoutMs;
	const timeoutMs = isUploadOrDownload ? uploadTimeoutMs : requestTimeoutMs;

	req.setTimeout(timeoutMs, () => {
		if (!res.headersSent) {
			try {
				res.status(408).json(buildErrorResponse(ERROR_CODES.REQUEST_TIMEOUT, "Request timed out"));
			} catch (_) { /* race condition — headers already sent */ }
		}
	});

	next();
});

const sentryRequestHandler = Sentry.Handlers?.requestHandler?.();
app.use(sentryRequestHandler || ((req, res, next) => next()));

app.use(createTimingMiddleware());



app.get("/api/ping", (req, res) => {
	if (res.headersSent) return;
	// Always respond immediately.
	res.status(200).json({ pong: true, version, timestamp: Date.now() });
});

app.post("/api/client-error", rateLimitClientError, (req, res) => {
	if (res.headersSent) return;
	const length = Number(req.get("content-length") || 0);
	if (length > 16 * 1024) return res.status(413).end();
	const clip = (value, max) => (typeof value === "string" ? value.slice(0, max) : undefined);
	const { message, stack, componentStack, url } = req.body || {};
	logError("Client Side Error Reported", {
		message: clip(message, 500),
		stack: clip(stack, 4000),
		componentStack: clip(componentStack, 4000),
		url: clip(url, 500),
		userAgent: clip(req.headers["user-agent"], 300),
	});
	res.status(204).end();
});

app.get("/api/metrics", (req, res) => {
	if (res.headersSent) return;
	if (isProduction) {
		return res.status(404).json(buildErrorResponse(ERROR_CODES.ROUTE_NOT_FOUND));
	}
	try {
		res.status(200).json({
			performance: getPerformanceSnapshot(),
			cache: getCacheStats(),
			timestamp: Date.now(),
		});
	} catch (error) {
		logError("Metrics endpoint failed", error);
		if (!res.headersSent) res.status(500).json({ error: "Failed to collect metrics" });
	}
});

app.use("/api/upload", uploadRoutes);
app.use("/api/file", fileRoutes);
app.use("/api/download", downloadRoutes);
app.use("/api/transfer", transferRoutes);
app.use("/api/nearby", nearbyRoutes);
app.use("/api/stats", statsRoutes);
app.use("/api/text", textRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/analytics", analyticsRoutes);



function getMongoStatus() {
	return mongoose.connection.readyState === 1 ? "connected" : "disconnected";
}

async function getRedisStatus() {
	return (await checkRedisConnection()) ? "connected" : "disconnected";
}

async function getR2Status() {
	return (await checkR2Connection()) ? "connected" : "disconnected";
}

async function withTimeout(promise, timeoutMs, fallbackValue) {
	let timerId;
	try {
		return await Promise.race([
			promise,
			new Promise((resolve) => { 
				timerId = setTimeout(() => resolve(fallbackValue), timeoutMs); 
			}),
		]);
	} catch (error) {
		return fallbackValue;
	} finally {
		if (timerId) clearTimeout(timerId);
	}
}

function formatUptimeHuman(totalSeconds) {
	const s = Math.max(0, Math.floor(totalSeconds));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const sec = s % 60;
	if (h > 0) return `${h}h ${m}m`;
	if (m > 0) return `${m}m ${sec}s`;
	return `${sec}s`;
}

let isHealthCheckRunning = false;
app.get("/api/health", async (req, res) => {
	try {
		if (res.headersSent) return;

		const isStale = !healthCache.payload || healthCache.expiresAt <= Date.now();

		const runHealthCheck = async () => {
			if (isHealthCheckRunning) return healthCache.payload;
			isHealthCheckRunning = true;
			try {
				const now = new Date();
				const activeTransfersPromise = isMongoReady()
					? Transfer.countDocuments({ isDeleted: false, expiresAt: { $gt: now } })
					: Promise.resolve(0);
				
				const [redisStatus, r2Status, activeTransfers] = await Promise.all([
					withTimeout(getRedisStatus(), HEALTH_CHECK_TIMEOUT_MS, "disconnected"),
					withTimeout(getR2Status(), HEALTH_CHECK_TIMEOUT_MS, "disconnected"),
					withTimeout(activeTransfersPromise, HEALTH_CHECK_TIMEOUT_MS, 0),
				]);
				const uptime = process.uptime();
				const payload = {
					status: "ok", version, uptime,
					uptimeHuman: formatUptimeHuman(uptime),
					mongodb: getMongoStatus(), redis: redisStatus, r2: r2Status,
					activeTransfers, timestamp: Date.now(),
				};
				healthCache = { expiresAt: Date.now() + HEALTH_CACHE_TTL_MS, payload };
				return payload;
			} catch (error) {
				logError("Background health check failed", error);
				return null;
			} finally {
				isHealthCheckRunning = false;
			}
		};

		if (healthCache.payload) {
			if (isStale) runHealthCheck();
			return res.json(healthCache.payload);
		}

		// First ever load: must wait
		const payload = await runHealthCheck();
		return res.json(payload || { status: "error" });
	} catch (error) {
		logError("Health check failed", error);
		if (res.headersSent) return;
		return res.status(200).json({
			status: "ok", version, uptime: process.uptime(),
			uptimeHuman: formatUptimeHuman(process.uptime()),
			mongodb: getMongoStatus(), redis: "disconnected", r2: "disconnected",
			activeTransfers: 0, timestamp: Date.now(),
		});
	}
});

if (process.env.NODE_ENV === "test") {
	app.get("/api/test-error", (req, res, next) => {
		next(new Error("Secret database error"));
	});
}

app.use((req, res) => {
	const origin = req.headers.origin;
	if (origin && isOriginAllowed(origin) && !res.getHeader("Access-Control-Allow-Origin")) {
		res.setHeader("Access-Control-Allow-Origin", origin);
		res.setHeader("Vary", "Origin");
	}
	const resp = buildErrorResponse(ERROR_CODES.ROUTE_NOT_FOUND);
	if (req.requestId) {
		resp.requestId = req.requestId;
	}
	res.status(404).json(resp);
});

// Use Sentry error handler if initialized (skip in test mode to prevent test errors from sending alerts).
if (process.env.SENTRY_DSN && process.env.NODE_ENV !== "test" && typeof Sentry.getClient === "function" && Sentry.getClient()) {
	Sentry.setupExpressErrorHandler(app);
}
app.use(errorHandler);



async function restoreActiveCountdowns() {
	if (!isMongoReady()) {
		logEvent("Skipping countdown restore - MongoDB not ready");
		return;
	}
	try {
		const active = await Transfer.find(
			{ isDeleted: false, expiresAt: { $gt: new Date() } },
			{ code: 1, expiresAt: 1 },
		).limit(2000).lean();
		for (const t of active) scheduleTransferCountdown(t.code, t.expiresAt);
		logEvent(`Restored ${active.length} active countdowns`);
	} catch (err) {
		logError("Failed to restore countdowns", err);
	}
}

function connectMongoWithRetry() {
	const isProduction = String(process.env.NODE_ENV || "").toLowerCase() === "production";
	// Retries delay
	const retryDelayMs = isProduction ? 5000 : 1000;
	let hasConnected = false;
	let hasAttempted = false;
	const tryConnect = async () => {
		try {
			await connectDB();
			if (!hasConnected) {
				hasConnected = true;
				logSuccess("MongoDB Connected");
				void restoreActiveCountdowns();
			}
			return true;
		} catch (error) {
			if (hasAttempted) logWarn("MongoDB connection failed, retrying...");
			hasAttempted = true;
			setTimeout(tryConnect, retryDelayMs);
			return false;
		}
	};
	return tryConnect();
}

function printStartupStatus(port, host) {
	logEvent("SwiftShare Server Starting");
	logSuccess("Cleanup Job Running");
	logSuccess(`Server Running on ${host}:${port}`);

	void connectMongoWithRetry().catch((error) => logError("MongoDB startup check failed", error));

	void Promise.all([getRedisStatus(), getR2Status()]).then(([redisStatus, r2Status]) => {
		if (!process.env.UPSTASH_REDIS_REST_URL) {
			logEvent("Redis Optional Cache Disabled");
		} else if (redisStatus === "connected") {
			logSuccess("Redis Connected");
		} else {
			logWarn("Redis Unavailable (optional)");
		}
		if (r2Status === "connected") logSuccess("R2 Connected");
		else logError("R2 Failed", null);
	}).catch((error) => logError("Service startup checks failed", error));

	if (process.env.SENTRY_DSN) logSuccess("Sentry Enabled");
	else logEvent("Sentry Disabled");
}

function startServer() {
	initSocket(server);
	const port = Number(process.env.PORT) || 3001;
	const host = process.env.HOST || "0.0.0.0";
	let retryTimer = null;
	const isNodemonRuntime = Boolean(process.env.nodemon) || /nodemon/i.test(String(process.env.npm_lifecycle_script || ""));

	server.on("error", (error) => {
		if (error?.code === "EADDRINUSE") {
			if (!isNodemonRuntime) { logError(`Port ${port} already in use`, error); process.exit(1); return; }
			logEvent(`Port ${port} in use, retrying in 1200ms`);
			if (!retryTimer) {
				retryTimer = setTimeout(() => {
					retryTimer = null;
					if (!isShuttingDown) server.listen(port, host);
				}, 1200);
			}
			return;
		}
		logError("Server failed to start", error);
	});

	server.listen(port, host, () => {
		// TCP socket tuning:
		// - keepAlive: keep the socket warm between requests to avoid reconnect cost
		// - noDelay (TCP_NODELAY): disables Nagle's algorithm, reducing latency for
		//   small writes at the expense of slightly more packets. Primarily a latency
		//   optimization, not a throughput guarantee. Node.js docs note the tradeoff.
		server.on('connection', (socket) => {
			socket.setKeepAlive(true, 65000)
			socket.setNoDelay(true)
		})
		startCleanupJob();
		printStartupStatus(port, host);

		// Prevent free tier sleep.
		const externalUrl = process.env.RENDER_EXTERNAL_URL;
		if (externalUrl) {
			// Render's free tier sleeps after 15 idle minutes; 10 leaves room for a slow ping.
			const PING_INTERVAL_MS = 10 * 60 * 1000;
			const THROTTLE_BACKOFF_MS = 5 * 60 * 1000; // 5 extra min on 429
			let pingTimer = null;

			function schedulePing(delayMs) {
				if (pingTimer) clearTimeout(pingTimer);
				pingTimer = setTimeout(doPing, delayMs);
				pingTimer.unref?.(); // Don't block process exit
			}

			async function doPing() {
				try {
					const controller = new AbortController();
					const timeoutId = setTimeout(() => controller.abort(), 10_000);
					const res = await fetch(`${externalUrl}/api/ping`, {
						headers: {
							'User-Agent': 'swiftshare-keepalive/1.0',
							'X-Keep-Alive': '1',
						},
						signal: controller.signal,
					});
					clearTimeout(timeoutId);
					if (res.status === 429) {
						logWarn(`Self-ping throttled (429) — backing off ${(PING_INTERVAL_MS + THROTTLE_BACKOFF_MS) / 60000}m`);
						schedulePing(PING_INTERVAL_MS + THROTTLE_BACKOFF_MS);
						return;
					}
					if (!res.ok) {
						logWarn(`Self-ping returned ${res.status} — retrying in 30s`);
						schedulePing(30_000);
						return;
					}
				} catch (err) {
					if (err?.name !== 'AbortError') {
						logError('Self-ping failed', err);
						schedulePing(30_000); // fast retry instead of waiting the full interval
						return;
					}
				}
				schedulePing(PING_INTERVAL_MS);
			}

			// Warmup ping on startup.
			schedulePing(30_000);
			logSuccess(`Keep-alive active — pinging ${externalUrl}/api/ping every 10m`);
		}
	});
}

let isShuttingDown = false;

async function gracefulShutdown(signal, onComplete) {
	if (isShuttingDown) return;
	isShuttingDown = true;
	logEvent(`${signal} received, shutting down gracefully`);

	const forceTimer = setTimeout(() => { 
		logError("Forced exit after shutdown timeout", null); 
		process.exit(1); 
	}, 8000);
	forceTimer.unref();

	try {
		// Close socket.io connections
		const { getIo } = require("./config/socket");
		const io = typeof getIo === "function" ? getIo() : null;
		if (io) {
			await new Promise((resolve) => { 
				io.close(() => resolve()); 
			});
		}
	} catch (socketError) { 
		logError("Socket cleanup failed during shutdown", socketError);
	}

	// Close HTTP server
	await new Promise((resolve) => { 
		server.close(() => resolve()); 
	});

	// Close MongoDB connection
	try { 
		if (mongoose.connection.readyState !== 0) {
			await mongoose.connection.close(); 
		}
	} catch (mongoError) { 
		logError("MongoDB close during shutdown failed", mongoError); 
	}

	clearTimeout(forceTimer);

	if (typeof onComplete === "function") { 
		onComplete(); 
		return; 
	}
	process.exit(0);
}

if (require.main === module) {
	startServer();
}

module.exports = { 
	app, 
	server, 
	corsOrigin, 
	isOriginAllowed,
	originsMatch, 
	isPlatformDeployOrigin 
};



process.on("unhandledRejection", (reason) => {
	logError("Unhandled promise rejection", reason instanceof Error ? reason : new Error(String(reason)));
	try { Sentry.captureException(reason); } catch { /* sentry optional */ }
});

process.on("uncaughtException", (error) => {
	logError("Uncaught exception", error);
	try { Sentry.captureException(error); } catch { /* sentry optional */ }
	// Ignore non-fatal stream errors.
	const isStreamError = error?.code === "ERR_STREAM_DESTROYED"
		|| error?.code === "ECONNRESET"
		|| error?.code === "EPIPE"
		|| /truncated|busboy|stream/i.test(error?.message || "");
	if (!isStreamError) void gracefulShutdown("uncaughtException");
});

process.on("SIGTERM", () => { void gracefulShutdown("SIGTERM"); });
process.on("SIGINT", () => { void gracefulShutdown("SIGINT"); });

if (Boolean(process.env.nodemon) || /nodemon/i.test(String(process.env.npm_lifecycle_script || ""))) {
	process.once("SIGUSR2", () => {
		void gracefulShutdown("SIGUSR2", () => { process.kill(process.pid, "SIGUSR2"); });
	});
}
