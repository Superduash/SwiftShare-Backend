const crypto = require("crypto");
const { logWarn } = require("./logger");

// HMAC-signed, expiring tokens. Used for download tickets: after a correct
// password, the client gets a ticket instead of putting the password in URLs
// (URLs end up in browser history, proxy logs and error trackers).

let secret = null;
function getSecret() {
	if (secret) return secret;
	const configured = String(process.env.TOKEN_SECRET || "");
	if (/^[0-9a-fA-F]{64}$/.test(configured)) {
		secret = Buffer.from(configured, "hex");
	} else if (configured.length >= 16) {
		// Derive a key from any reasonably long secret, separated from other uses.
		secret = crypto.createHmac("sha256", configured).update("swiftshare:download-ticket").digest();
	} else {
		logWarn("TOKEN_SECRET missing or invalid: using a per-process random secret (tickets reset on restart)");
		secret = crypto.randomBytes(32);
	}
	return secret;
}

function sign(payload, ttlMs) {
	const body = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + ttlMs })).toString("base64url");
	const mac = crypto.createHmac("sha256", getSecret()).update(body).digest("base64url");
	return `${body}.${mac}`;
}

function verify(token) {
	if (typeof token !== "string" || token.length > 1024) return null;
	const [body, mac] = token.split(".");
	if (!body || !mac) return null;
	const expected = crypto.createHmac("sha256", getSecret()).update(body).digest("base64url");
	if (expected.length !== mac.length || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(mac))) return null;
	try {
		const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
		if (!payload || typeof payload.exp !== "number" || payload.exp < Date.now()) return null;
		return payload;
	} catch {
		return null;
	}
}

const DOWNLOAD_TICKET_TTL_MS = 30 * 60 * 1000;

// Bound to the transfer's _id, so a recycled code can't reuse an old ticket.
function issueDownloadTicket(transfer) {
	return sign({ t: "dl", id: String(transfer._id), c: transfer.code }, DOWNLOAD_TICKET_TTL_MS);
}

function isValidDownloadTicket(token, transfer) {
	const payload = verify(token);
	return Boolean(payload && payload.t === "dl" && payload.id === String(transfer?._id) && payload.c === transfer?.code);
}

module.exports = { sign, verify, issueDownloadTicket, isValidDownloadTicket, DOWNLOAD_TICKET_TTL_MS };
