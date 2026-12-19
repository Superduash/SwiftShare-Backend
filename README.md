<p align="center">
  <img src="https://capsule-render.vercel.app/api?type=waving&height=220&color=0:0f172a,45:1e1b4b,75:4c1d95,100:06b6d4&text=SwiftShare%20Backend&fontSize=56&fontColor=ffffff&animation=fadeIn&fontAlignY=40&desc=Uploads%2C%20codes%2C%20expiry%20and%20live%20updates%20for%20SwiftShare&descAlignY=63&descColor=e0e7ff&descSize=18" alt="SwiftShare Backend" />
</p>

<p align="center">
  <a href="https://swiftsharegg.vercel.app"><img src="https://img.shields.io/badge/Live%20app-swiftsharegg.vercel.app-7c3aed?style=for-the-badge&labelColor=0f172a" alt="Live app" /></a>
  &nbsp;
  <a href="https://github.com/Superduash/SwiftShare"><img src="https://img.shields.io/badge/Frontend-SwiftShare-06b6d4?style=for-the-badge&labelColor=0f172a" alt="Frontend repo" /></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-0.8.6-7c3aed?style=flat-square" alt="Version 0.8.6" />
  <img src="https://img.shields.io/badge/Node.js-22-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22" />
  <img src="https://img.shields.io/badge/Express-5-000000?style=flat-square&logo=express&logoColor=white" alt="Express 5" />
  <img src="https://img.shields.io/badge/MongoDB-Atlas-47A248?style=flat-square&logo=mongodb&logoColor=white" alt="MongoDB" />
  <img src="https://img.shields.io/badge/Cloudflare-R2-F38020?style=flat-square&logo=cloudflare&logoColor=white" alt="Cloudflare R2" />
  <img src="https://img.shields.io/badge/Socket.IO-4-010101?style=flat-square&logo=socketdotio&logoColor=white" alt="Socket.IO" />
</p>

The API behind [SwiftShare](https://swiftsharegg.vercel.app). It takes uploads, hands out 6-digit codes, serves downloads, deletes transfers when they expire, and pushes live updates to the sender. The web app lives in [SwiftShare](https://github.com/Superduash/SwiftShare).

---

## What it does

- **Uploads.** The browser uploads straight to Cloudflare R2 with presigned URLs (`/api/upload/init` then `/complete`). If that fails, files stream through the API with Busboy, never touching disk. Limits: 10 files, 100 MB in total, 256 KB of text.
- **Codes.** 6-digit codes from `crypto.randomInt`, checked against active transfers before use. Wrong-code lookups are rate limited per IP.
- **Expiry.** Each transfer lives 10 minutes, 1 hour or 5 hours. A cleanup job deletes the files from R2 and marks the record deleted. Burn-after-download transfers are claimed atomically, so only one person can open them.
- **Passwords.** Hashed with bcrypt. 5 wrong guesses lock the transfer for 15 minutes. Downloads use short-lived signed tickets.
- **Live updates.** Socket.IO rooms tell the sender when someone views or downloads, and power the Nearby list (same Wi-Fi by IPv4 /24, same hotspot by IPv6 /64).
- **Admin.** Password login (2FA optional) with a 90-day session, anonymous visit stats, transfer list and CSV export.

## API

| Area | Endpoints |
|---|---|
| Health | `GET /api/ping` (no database, used by Render), `GET /api/health` |
| Upload | `POST /api/upload/init`, `POST /api/upload/complete`, `POST /api/upload`, `POST /api/upload/clipboard`, `POST /api/text/share` |
| Open a transfer | `GET /api/file/:code`, `GET /api/file/:code/text` |
| Download | `GET /api/download/:code`, `GET /api/download/:code/single/:index`, `GET /api/download/:code/preview/:index` |
| Sender controls | `GET /api/transfer/:code/status`, `GET /api/transfer/:code/activity`, `POST /api/transfer/:code/extend`, `DELETE /api/transfer/:code`, `PATCH /api/transfer/:code/nearby` |
| Password and burn | `POST /api/transfer/:code/verify-password`, `POST /api/transfer/:code/burn-finalize` |
| Nearby | `GET /api/nearby` |
| Analytics | `POST /api/analytics/pv` (anonymous page views) |
| Admin | `/api/admin/*` (login, session, overview, traffic, transfers, export, 2FA) |

## Run it locally

You need Node.js 22, a MongoDB database (Atlas free tier works) and a Cloudflare R2 bucket.

```bash
git clone https://github.com/Superduash/SwiftShare-Backend.git
cd SwiftShare-Backend
npm install
cp .env.example .env     # then fill it in
npm run dev              # http://localhost:3001
```

The variables that matter:

| Variable | What it's for |
|---|---|
| `MONGODB_URI` | MongoDB connection string |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`, `R2_ENDPOINT` | Cloudflare R2 storage |
| `FRONTEND_URL`, `SHARE_BASE_URL` | Where the web app runs (CORS and share links) |
| `TOKEN_SECRET` | Signs download tickets |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Rate limits shared across instances (optional, falls back to memory) |
| `ADMIN_ENABLED`, `ADMIN_USERNAME`, `ADMIN_PASSWORD_HASH`, `ADMIN_JWT_SECRET` | Admin panel. Make the hash with `npm run admin:hash` |
| `ADMIN_SESSION_TTL_MINUTES` | Admin session length, default 129600 (90 days) |

See `.env.example` for the rest, with comments.

## Tests

```bash
npm test
```

Jest covers uploads, share codes, password lockouts and burn claims, the admin API, CORS, security headers and error handling.

## Deploying

`render.yaml` sets up a Render web service. Secrets are added in the Render dashboard. Render's free plan sleeps after 15 idle minutes, so the server pings its own `/api/ping` every 10 minutes while it runs. After a deploy, check that `/api/ping` reports the new version before deploying the frontend.

## License

[MIT](LICENSE)
