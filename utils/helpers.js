const path = require("path");
const crypto = require("crypto");
const net = require("net");

const BLOCKED_EXTENSIONS = new Set([
	".exe",
	".bat",
	".sh",
	".cmd",
	".msi",
	".scr",
	".com",
	".vbs",
	".ps1",
	".jar",
	".pif",
	".apk",
	".dmg",
	".hta",
	".lnk",
	".reg",
	".vbe",
	".wsf",
	".cpl",
]);

const DANGEROUS_SIGNATURES = [
	Buffer.from([0x4d, 0x5a]), // MZ (Windows PE)
	Buffer.from([0x7f, 0x45, 0x4c, 0x46]), // ELF (Linux executable)
	Buffer.from([0xca, 0xfe, 0xba, 0xbe]), // Mach-O universal binary
	Buffer.from([0xfe, 0xed, 0xfa, 0xce]), // Mach-O 32-bit
	Buffer.from([0xfe, 0xed, 0xfa, 0xcf]), // Mach-O 64-bit
];

function validateOwnershipToken(transfer, req) {
  const rawProvided = req.headers['x-ownership-token'] || req.body?.ownershipToken || '';
  const provided = (typeof rawProvided === 'string' ? rawProvided : '').trim();
  const stored = String(transfer.ownershipToken || '').trim();
  
  // Every transfer gets a token at creation, and cancel/expiry clear it.
  // An empty stored token therefore means "no owner", never "anyone".
  if (!stored) return false;
  
  // If token is required but not provided, deny
  if (!provided) return false;
  
  if (provided.length !== stored.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(stored));
  } catch (error) {
    return false;
  }
}

/**
 * Safely parse environment variable as positive integer with fallback
 * @param {string} value - Environment variable value
 * @param {number} defaultValue - Fallback value if parsing fails
 * @param {number} [min] - Optional minimum value
 * @param {number} [max] - Optional maximum value
 * @returns {number} Parsed integer or default
 */
function parseEnvInt(value, defaultValue, min = 0, max = Infinity) {
	try {
		const parsed = Number(value);
		if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
			return defaultValue;
		}
		return Math.floor(parsed);
	} catch (error) {
		return defaultValue;
	}
}

function normalizeIp(ip) {
	const raw = String(ip || "").trim();
	
	// Handle IPv6-mapped IPv4 addresses (::ffff:192.168.1.1 -> 192.168.1.1)
	if (raw.startsWith("::ffff:")) {
		return raw.replace("::ffff:", "");
	}
	
	// Handle IPv6 localhost (::1 -> 127.0.0.1 for consistency)
	if (raw === "::1") {
		return "127.0.0.1";
	}
	
	return raw;
}

function validIpOrEmpty(value) {
	const ip = normalizeIp(value);
	return net.isIP(ip) ? ip : "";
}

// Production runs behind Cloudflare, which overwrites CF-Connecting-IP with the
// real client address, so that header is trustworthy there. Every other source
// is Express's req.ip, which honours the "trust proxy" hop count and so can't be
// spoofed with X-Forwarded-For / X-Real-IP. Values that aren't valid IPs are ignored.
function getClientIp(req) {
	try {
		if (String(process.env.TRUST_CF_CONNECTING_IP || "true").toLowerCase() !== "false") {
			const cfIp = validIpOrEmpty(req.headers?.["cf-connecting-ip"]);
			if (cfIp) return cfIp;
		}
		return validIpOrEmpty(req.ip) || validIpOrEmpty(req.socket?.remoteAddress) || "";
	} catch (error) {
		return "";
	}
}

// Network key used for "nearby" discovery.
// IPv4: the full public address. Devices on one Wi-Fi or hotspot share it through
// NAT; a /24 would show transfers to strangers on the same ISP block.
// IPv6: the /64 prefix (one home or hotspot network) with a trailing colon, so
// prefix matching can't spill into a longer, unrelated segment.
function getSubnet(ip) {
	try {
		const normalized = normalizeIp(ip);
		const version = net.isIP(normalized);
		if (version === 4) return normalized;
		if (version === 6) {
			const expanded = expandIpv6(normalized);
			if (!expanded) return "";
			return `${expanded.slice(0, 4).join(":")}:`;
		}
		return "";
	} catch (error) {
		return "";
	}
}

function expandIpv6(address) {
	const lower = String(address).toLowerCase();
	const [head, tail = ""] = lower.split("::");
	const headParts = head ? head.split(":") : [];
	const tailParts = tail ? tail.split(":") : [];
	if (!lower.includes("::") && headParts.length !== 8) return null;
	const missing = 8 - headParts.length - tailParts.length;
	if (missing < 0) return null;
	return [...headParts, ...Array(missing).fill("0"), ...tailParts].map((p) => p.replace(/^0+(?=.)/, ""));
}

// Mongo regex matching stored sender IPs on the same network key.
function subnetMatchRegex(subnet) {
	const value = String(subnet || "");
	if (!value) return null;
	const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return value.endsWith(":") ? `^${escaped}` : `^${escaped}$`;
}

// Same network key, but compared against a stored IP that may be IPv6 written
// in compressed form: normalise it first.
function isSameNetwork(subnet, ip) {
	return Boolean(subnet) && getSubnet(ip) === subnet;
}

function getDeviceName(userAgent = "") {
	const ua = String(userAgent || "");

	let browser = "Browser";
	if (/Edg\//i.test(ua)) {
		browser = "Edge";
	} else if (/OPR\//i.test(ua) || /Opera/i.test(ua)) {
		browser = "Opera";
	} else if (/Chrome\//i.test(ua) && !/Edg\//i.test(ua)) {
		browser = "Chrome";
	} else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) {
		browser = "Safari";
	} else if (/Firefox\//i.test(ua)) {
		browser = "Firefox";
	}

	let platform = "Device";
	if (/iPhone/i.test(ua)) {
		platform = "iPhone";
	} else if (/iPad/i.test(ua)) {
		platform = "iPad";
	} else if (/Android/i.test(ua)) {
		platform = "Android";
	} else if (/Windows/i.test(ua)) {
		platform = "Windows";
	} else if (/Mac OS X|Macintosh/i.test(ua)) {
		platform = "Mac";
	} else if (/Linux/i.test(ua)) {
		platform = "Linux";
	}

	return `${browser} on ${platform}`;
}

function mimeToIcon(mimeType = "") {
	const mime = String(mimeType || "").toLowerCase();

	if (mime.includes("pdf")) {
		return "pdf";
	}
	if (mime.startsWith("image/")) {
		return "image";
	}
	if (mime.startsWith("video/")) {
		return "video";
	}
	if (mime.includes("zip") || mime.includes("compressed")) {
		return "zip";
	}
	if (mime.includes("word") || mime.includes("msword") || mime.includes("officedocument.wordprocessingml")) {
		return "doc";
	}

	return "file";
}

function formatBytes(bytes) {
	const value = Number(bytes || 0);
	if (value <= 0) {
		return "0 B";
	}

	const units = ["B", "KB", "MB", "GB", "TB"];
	const exponent = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
	const size = value / Math.pow(1024, exponent);
	return `${size.toFixed(exponent === 0 ? 0 : 2)} ${units[exponent]}`;
}

function sanitizeFilename(name = "file") {
	const baseName = path.basename(String(name));
	const sanitized = baseName
		.replace(/[<>:"/\\|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "_")
		.replace(/\s+/g, " ")
		.trim();

	if (!sanitized) {
		return `file_${Date.now()}`;
	}

	return sanitized;
}

function isBlockedExtension(name = "") {
	const extension = path.extname(String(name || "")).toLowerCase();
	return BLOCKED_EXTENSIONS.has(extension);
}

function hasDangerousSignature(bufferLike) {
	if (!bufferLike) {
		return false;
	}

	const buffer = Buffer.isBuffer(bufferLike)
		? bufferLike
		: Buffer.from(bufferLike);

	for (const signature of DANGEROUS_SIGNATURES) {
		if (buffer.length < signature.length) {
			continue;
		}

		if (buffer.subarray(0, signature.length).equals(signature)) {
			return true;
		}
	}

	return false;
}

function getTotalSize(files = []) {
	return files.reduce((total, file) => total + Number(file?.size || 0), 0);
}

function isTransferExpired(transfer) {
	return Boolean(transfer?.expiresAt) && new Date(transfer.expiresAt).getTime() < Date.now();
}

function getRequestFingerprint(req) {
	try {
		const ip = getClientIp(req);
		const userAgent = String(req?.get?.("user-agent") || req?.headers?.["user-agent"] || "");
		return crypto
			.createHash("sha256")
			.update(`${ip}|${userAgent}`)
			.digest("hex");
	} catch (error) {
		// Fallback fingerprint if hashing fails
		return crypto.randomBytes(16).toString("hex");
	}
}

function isBurnClaimOwner(transfer, req) {
	if (!transfer?.claimantToken && !transfer?.burnClaimOwner) {
		return false;
	}

	let providedToken = "";
	if (req && typeof req.get === "function") {
		providedToken = req.get("x-claimant-token") || req.query?.claimantToken || "";
	} else if (typeof req === "string") {
		providedToken = req;
	}

	if (transfer.claimantToken) {
		return safeEqual(transfer.claimantToken, providedToken);
	}

	// Legacy fallback
	const fingerprint = typeof req === "string" ? req : getRequestFingerprint(req);
	return transfer.burnClaimOwner === fingerprint;
}

function isBurnClaimOpen(transfer) {
	return Boolean(transfer?.burnAfterDownload && (transfer?.claimantToken || transfer?.burnClaimOwner) && !transfer?.isDeleted);
}

function safeEqual(a, b) {
	if (typeof a !== "string" || typeof b !== "string" || !a || a.length !== b.length) return false;
	try {
		return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
	} catch {
		return false;
	}
}

// RFC 6266 / 5987 Content-Disposition. Node throws on header values containing
// non-Latin-1 characters, so filename= carries an ASCII fallback and the real
// name goes in filename*.
function contentDisposition(type, filename) {
	const name = String(filename || "download");
	const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "download";
	const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
	return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function getTransferStatus(transfer) {
	if (!transfer) {
		return "DELETED";
	}

	if (transfer.isDeleted && transfer.cancelledAt) {
		return "CANCELLED";
	}

	if (transfer.isDeleted) {
		return "DELETED";
	}

	if (isBurnClaimOpen(transfer)) {
		return "CLAIMED";
	}

	if (isTransferExpired(transfer)) {
		return "EXPIRED";
	}

	return "ACTIVE";
}

module.exports = {
	normalizeIp,
	getClientIp,
	getSubnet,
	subnetMatchRegex,
	isSameNetwork,
	safeEqual,
	contentDisposition,
	getDeviceName,
	mimeToIcon,
	formatBytes,
	sanitizeFilename,
	isBlockedExtension,
	hasDangerousSignature,
	getTotalSize,
	isTransferExpired,
	getRequestFingerprint,
	isBurnClaimOwner,
	isBurnClaimOpen,
	getTransferStatus,
	validateOwnershipToken,
	parseEnvInt,
	// Backward-compatible aliases used by existing Hour 1-3 code.
	extractClientIp: getClientIp,
	parseDeviceName: getDeviceName,
};
