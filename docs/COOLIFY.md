# Deploying on a Hostinger VPS with Coolify

This guide runs the API, Redis and the admin dashboard on a single Hostinger VPS
managed by [Coolify](https://coolify.io) v4. MongoDB runs on **MongoDB Atlas** and media runs on
**LiveKit Cloud**. Everything else in [DEPLOYMENT.md](DEPLOYMENT.md) still applies; this page covers
only the Coolify-specific setup.

The API is `bigbossapi.asadsoft.cloud` and the admin dashboard is `bigbosslive.asadsoft.cloud`.
Replace the remaining `example.com` placeholders (the Coolify panel) with your own domains.
Games are hosted by AsadSoft (see [GAMES.md](GAMES.md)); nothing here deploys them.

## 1. What runs where

| Component | Where | Coolify resource | Public URL | Container port |
|---|---|---|---|---|
| API (Express, Socket.IO, BullMQ workers) | VPS | Application, Dockerfile `backend/Dockerfile` | `https://bigbossapi.asadsoft.cloud` | 3000 |
| Redis 7 | VPS | Database, Redis | none (internal only) | 6379 |
| Admin dashboard | VPS | Application, Dockerfile `admin/Dockerfile` | `https://bigbosslive.asadsoft.cloud` | 80 |
| Share links (link-web) | VPS | Application, Dockerfile `link-web/Dockerfile` | `https://bigbosslive.ctll.online` | 3000 |
| MongoDB (replica set) | MongoDB Atlas | none | none | n/a |
| LiveKit SFU | LiveKit Cloud | none | `wss://<project>.livekit.cloud` | n/a |
| Auth, FCM | Firebase | none | none | n/a |
| Games | AsadSoft | none | `https://games.asadsoft.cloud` | n/a |
| Uploads | Cloudflare R2 / S3 | none | `S3_PUBLIC_BASE_URL` | n/a |

Coolify's Traefik proxy terminates TLS (Let's Encrypt) and forwards WebSocket upgrades, so
Socket.IO works without extra configuration. All the images build from the **repository root**
(the root `.dockerignore` keeps the build context small).

## 2. Prepare the Hostinger VPS

1. **Plan:** at least 2 vCPU and 8 GB RAM (for example KVM 2). The API itself is light, but
   building the admin bundle on the server needs memory.
2. **OS:** in hPanel → VPS → *OS & Panel*, pick **Ubuntu 24.04 with Coolify** (Hostinger's
   template), or plain Ubuntu 24.04 and then, as root:
   ```bash
   curl -fsSL https://cdn.coollabs.io/coolify/install.sh | bash
   ```
3. **Swap** (avoids out-of-memory kills during `npm ci` / `vite build`):
   ```bash
   fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
   echo '/swapfile none swap sw 0 0' >> /etc/fstab
   ```
4. **Firewall** (hPanel → VPS → *Security* → *Firewall*): allow inbound TCP `22`, `80`, `443`,
   `8000` (Coolify dashboard), `6001` and `6002` (Coolify realtime and terminal). Once the
   dashboard has its own domain (step 6), you can close `8000`.
5. **DNS:** create `A` records pointing at the VPS IP for `api`, `admin` and `coolify`.
   If you use Cloudflare, start with *DNS only* (grey cloud) until certificates are issued. See
   `TRUST_PROXY` below if you later turn the proxy on.
6. Open `http://<vps-ip>:8000`, create the admin account, then in *Settings* set the instance
   domain to `https://coolify.example.com`.

## 3. External services

### MongoDB Atlas

The API uses multi-document transactions, so it needs a replica set. Every Atlas cluster is one.

1. Create a cluster in the region closest to the VPS. Use **M10 or larger for production**,
   because continuous backup and point-in-time restore protect the `ledger`. A free or Flex tier
   is fine for staging.
2. *Database Access:* create a user with `readWrite` on `bigbosslive`.
3. *Network Access:* add the VPS public IP. Without it, the API hangs at boot and then fails with a
   server selection timeout.
4. Copy the SRV connection string and add the write options:
   `mongodb+srv://USER:PASS@cluster0.xxxxx.mongodb.net/?retryWrites=true&w=majority&appName=bigboss`
   URL-encode special characters in the password.

### LiveKit Cloud

1. Create a project and an API key/secret (*Settings → Keys*).
2. *Settings → Webhooks:* add `https://bigbossapi.asadsoft.cloud/v1/webhooks/livekit`, signed with the
   **same API key** the backend uses. Viewer counts and room presence depend on this webhook.

### Firebase

1. *Project settings → Service accounts → Generate new private key*, then base64 it on one line:
   ```bash
   base64 -i service-account.json | tr -d '\n'
   ```
   The result goes into `FIREBASE_SERVICE_ACCOUNT_BASE64`. Don't commit the JSON.
2. *Authentication → Settings → Authorised domains:* add `bigbosslive.asadsoft.cloud`.
3. For Play purchases, give the same service account *View financial data* and *Manage orders*
   in Play Console.

### Object storage (R2 / S3)

R2 credentials can also be set from the admin dashboard (Settings → Storage (R2), passcode
`STORAGE_SETTINGS_PASSCODE`). Saved values override the `S3_*` env vars within ~30 seconds, with
no redeploy; "Revert to env" goes back to them.

Create the bucket, a public CDN domain (`S3_PUBLIC_BASE_URL`), and a CORS rule that allows `PUT`
and `GET` (uploads go straight from the apps and the admin dashboard by presigned URL). The admin
dashboard uploads from the browser, so its origin must be listed, and the signed `Cache-Control`
header must be allowed:

```json
[
  {
    "AllowedOrigins": ["https://bigbosslive.asadsoft.cloud"],
    "AllowedMethods": ["PUT", "GET"],
    "AllowedHeaders": ["Content-Type", "Cache-Control"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

*Settings → Storage (R2) → Apply CORS rule* writes exactly this rule for the origins in the API's
`CORS_ORIGINS`. That needs an R2 token with *Admin Read & Write*; with an object-only token, paste
the JSON under R2 → bucket → *Settings → CORS policy* instead.

The mobile app is not a browser and needs no CORS entry. If an admin upload fails with *Could not
reach file storage* (the browser's `OPTIONS` preflight gets a 403 from R2), this rule is the first
thing to check.

## 4. Coolify project and Git source

1. *Sources → + Add → GitHub App*, install it on the repository.
2. *Projects → + Add* → `bigbosslive` → environment `production`.
3. Every application below uses the same Git source, branch `main`, and **Base Directory `/`**.
   Auto-deploy on push is enabled by default for GitHub App sources.

## 5. Redis

1. In the project: *+ New → Databases → Redis* (7.x).
2. Keep the generated password. Leave **Make it publicly available** off.
3. *Custom Redis Configuration:*
   ```
   maxmemory-policy noeviction
   appendonly yes
   ```
   BullMQ needs `noeviction`, because evicted job keys are silently lost jobs.
4. Start it and copy the **Redis URL (internal)**, for example
   `redis://default:<password>@<resource-uuid>:6379/0`. It becomes `REDIS_URL`.
5. *Backups:* Coolify has no scheduled backups for Redis. It holds only rate-limit counters and
   job queues, so the AOF on the volume is enough.

## 6. API (backend)

*+ New → Application → Private Repository (with GitHub App)* → this repo.

**General**

| Setting | Value |
|---|---|
| Build Pack | `Dockerfile` |
| Base Directory | `/` |
| Dockerfile Location | `/backend/Dockerfile` |
| Ports Exposes | `3000` |
| Ports Mappings | *(leave empty: Traefik routes by domain, and a host port blocks rolling updates)* |
| Domains | `https://bigbossapi.asadsoft.cloud` |
| Post-deployment Command | `node dist/cli/scripts/migrate.js` |

**Health check** (*Health Checks* tab): enabled, path `/healthz`, port `3000`. Coolify waits for
the new container to be healthy before it switches traffic (rolling update). Don't use `/readyz`
here: a brief Atlas or Redis blip would mark the container unhealthy and take the API out of the
proxy.

**Environment variables:** set every one to runtime only, with *Available at Buildtime*
**unchecked**. The image doesn't read them during the build, and a build-time
`NODE_ENV=production` is what Coolify warns about. The Dockerfiles install dev dependencies
regardless (`npm ci --include=dev`).

| Variable | Value |
|---|---|
| `NODE_ENV` | `production` |
| `PORT` | `3000` |
| `LOG_LEVEL` | `info` |
| `TRUST_PROXY` | `1` (Traefik). Use `2` if Cloudflare's orange-cloud proxy sits in front. |
| `PUBLIC_BASE_URL` | `https://bigbossapi.asadsoft.cloud` |
| `CORS_ORIGINS` | `https://bigbosslive.asadsoft.cloud` |
| `MONGODB_URI` | Atlas SRV string from §3 |
| `MONGODB_DB` | `bigbosslive` |
| `REDIS_URL` | internal Redis URL from §5 |
| `FIREBASE_PROJECT_ID` | your Firebase project id |
| `FIREBASE_SERVICE_ACCOUNT_BASE64` | base64 JSON from §3 |
| `LIVEKIT_URL` | `wss://<project>.livekit.cloud` |
| `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET` | from LiveKit Cloud |
| `LIVEKIT_TOKEN_TTL_SECONDS` | `21600` |
| `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_PUBLIC_BASE_URL` | storage credentials (`S3_REGION=auto` for R2); overridden by dashboard settings |
| `STORAGE_SETTINGS_PASSCODE` | passcode for Settings → Storage (R2) in the dashboard (default `9797`) |
| `GOOGLE_PLAY_PACKAGE_NAME` | `com.bigbosslive.bigboss_live` |
| `LINK_SERVICE_KEY` | shared with link-web, see §7.1 (`openssl rand -hex 32`) |
| `APPLE_BUNDLE_ID`, `APPLE_ISSUER_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY_BASE64`, `APPLE_ENVIRONMENT` | App Store Server API (`base64 -i AuthKey_XXX.p8 \| tr -d '\n'`) |
| `JOBS_ENABLED` | `true` |
| `AGENCY_RESET_TIMEZONE` | `Asia/Dhaka` |
| `ASADSOFT_API_URL`, `ASADSOFT_API_KEY`, `ASADSOFT_API_SECRET`, `ASADSOFT_WALLET_TOKEN` | AsadSoft games: all four or none, see [GAMES.md](GAMES.md) |
| `GAMES_REPORT_TIMEZONE` | `Asia/Dhaka` (day boundaries of the games reports) |
| `SIGHTGUARD_ENABLED`, `SIGHTGUARD_API_URL`, `SIGHTGUARD_API_KEY`, `SIGHTGUARD_WEBHOOK_SECRET`, `SIGHTGUARD_LIVEKIT_CONNECTION_ID`, `SIGHTGUARD_VIDEO_ENABLED` | content moderation (optional, off by default; uploaded-video checks stay off), see [sightguard.md](sightguard.md) |

The server validates its environment at boot and refuses to start in production without
`REDIS_URL`, `LIVEKIT_*` and `FIREBASE_PROJECT_ID`. Any problem shows up as one error in the
deployment logs, listing every bad variable.

Mark secrets (`*_SECRET`, `*_BASE64`, `MONGODB_URI`, `REDIS_URL`, `S3_SECRET_ACCESS_KEY`,
`SIGHTGUARD_API_KEY`, `ASADSOFT_API_KEY`, `ASADSOFT_WALLET_TOKEN`) as
locked in Coolify so they aren't shown in the UI.

## 7. Admin dashboard

Create one more application from the same repository:

| Setting | Admin |
|---|---|
| Build Pack | `Dockerfile` |
| Base Directory | `/` |
| Dockerfile Location | `/admin/Dockerfile` |
| Ports Exposes | `80` |
| Domains | `https://bigbosslive.asadsoft.cloud` |

Vite bakes `VITE_*` values into the bundle **at build time**. Add them as environment variables
with **Build Variable** (*Available at Buildtime*) checked. After changing one, **redeploy**:
a restart isn't enough.

| Variable | Admin |
|---|---|
| `VITE_API_URL` | `https://bigbossapi.asadsoft.cloud` |
| `VITE_FIREBASE_API_KEY` | Firebase web config |
| `VITE_FIREBASE_AUTH_DOMAIN` | Firebase web config |
| `VITE_FIREBASE_PROJECT_ID` | Firebase web config |
| `VITE_FIREBASE_APP_ID` | Firebase web config |

The image serves static files with nginx and the same headers as `admin/vercel.json`, with an
SPA fallback. Hashed `/assets/*` files are cached for a year, and `index.html` is never cached, so a
redeploy takes effect right away.

## 7.1 Share links (link-web)

The app shares links on `bigbosslive.ctll.online` (`LINK_HOST`), for example
`https://bigbosslive.ctll.online/live/<roomId>`, `/u/<shortId>` and `/post/<postId>`. The list of link kinds
is `DEEP_LINK_ROUTES` in `packages/shared`.

- **App installed:** Android App Links and iOS Universal Links open the app on that screen. A
  signed-out user signs in first, then lands there.
- **No app, or an in-app browser:** link-web renders a preview page (OpenGraph tags, "Open in
  BigBoss Live" on Android, the Smart App Banner and store buttons on iOS). Removed or unknown
  content is a real 404. Previews come from the API's anonymous
  `GET /v1/share/preview/:kind/:id`.

**Coolify application:** Dockerfile `/link-web/Dockerfile`, base directory `/`, port `3000`,
domain `https://bigbosslive.ctll.online`. Point the host's DNS A record at the VPS first.

| Variable | Value |
|---|---|
| `NODE_ENV` | `production` |
| `PUBLIC_HOST` | `bigbosslive.ctll.online` (the default) |
| `API_INTERNAL_URL` | the API's internal URL, e.g. `http://<api-container>:3000` |
| `LINK_SERVICE_KEY` | same value as the API's |
| `CLIENT_IP_HEADER` | `x-forwarded-for` (Traefik), or `cf-connecting-ip` behind Cloudflare's proxy |
| `ANDROID_PACKAGE` | `com.bigbosslive.bigboss_live` |
| `ANDROID_SHA256_FINGERPRINTS` | SHA-256 of every release signing certificate, comma-separated (below) |
| `ANDROID_STORE_URL` | Play listing (or an https APK page); empty shows "coming soon" |
| `IOS_BUNDLE_ID` | `com.bigbosslive.bigbossLive` |
| `APPLE_TEAM_ID` | 10-character Team ID; until set, iOS Universal Links stay off |
| `IOS_APP_STORE_ID` | numeric App Store id (Smart App Banner, store button) |

**Fingerprints.** The upload key:
`keytool -list -v -keystore app/android/app/upload-keystore.jks -alias upload | grep SHA256`.
Once on Google Play, also add the *App signing key certificate* SHA-256 (Play Console → Test and
release → App integrity). Debug-signed builds open links in the browser.

**The apps default to this host** (Dart, the Android manifest and the iOS Runner `LINK_HOST`
build setting), so a normal build needs nothing extra. To use another host, pass
`--dart-define=LINK_HOST=<host>` (Dart and Android) and change the Runner target's `LINK_HOST`
build setting on iOS. Also select the signing Team in Xcode; automatic signing enables
Associated Domains on the App ID.

**Verify:**
```bash
curl -si https://bigbosslive.ctll.online/.well-known/assetlinks.json | head -3            # 200, application/json, no redirect
curl -si https://bigbosslive.ctll.online/.well-known/apple-app-site-association | head -3
adb shell pm verify-app-links --re-verify com.bigbosslive.bigboss_live
adb shell pm get-app-links com.bigbosslive.bigboss_live                       # bigbosslive.ctll.online: verified
adb shell am start -a android.intent.action.VIEW -d https://bigbosslive.ctll.online/live/<roomId>
```
On iPhone, tap a link in Notes or Messages (typing it into Safari never opens apps). Apple's CDN
can take up to a day to pick up a changed association file.

## 8. First deploy

1. Deploy **Redis**, then the **API**. Watch the deployment log until the health check passes.
   The post-deployment command creates indexes and applies migrations.
2. In the API resource, open **Terminal** (working directory `/app/backend`) and run:
   ```bash
   node dist/cli/scripts/seed.js                                   # catalog data, idempotent
   node dist/cli/scripts/set-admin.js owner@example.com superadmin # first dashboard admin
   ```
   The owner account must already exist in Firebase Auth (sign in once from the app or console).
   Never run `demo-data.js` in production.
3. Deploy **admin**.
4. Sign in at `https://bigbosslive.asadsoft.cloud`, then:
   - set *Settings* (economy, features, app links)
   - in *Games*, sync the AsadSoft catalogue, upload icons and switch games on
     ([GAMES.md](GAMES.md) covers the AsadSoft operator setup and the wallet check)
   - create recharge packages whose ids match your store product ids
5. Build the mobile apps against the API:
   `flutter build appbundle --dart-define=API_URL=https://bigbossapi.asadsoft.cloud` (see
   [app/README.md](../app/README.md)).

## 9. Verify

```bash
curl -s https://bigbossapi.asadsoft.cloud/healthz        # {"status":"ok"}
curl -s https://bigbossapi.asadsoft.cloud/readyz         # {"mongo":true,"redis":true}
curl -si https://bigbossapi.asadsoft.cloud/metrics | head -1   # 404: blocked for proxied traffic
curl -si "https://bigbossapi.asadsoft.cloud/socket.io/?EIO=4&transport=polling" | head -1   # 200
curl -sI https://bigbosslive.asadsoft.cloud/some/deep/link | grep -i x-frame-options   # DENY (SPA fallback)
curl -s https://bigbossapi.asadsoft.cloud/v1/webhooks/asadsoft/balance?playerId=x   # 401: needs the wallet token
```

Then go live from the app and confirm the room appears in the live list with a viewer count.
That exercises LiveKit tokens and the webhook end to end.

## 10. Operations

- **Logs:** each resource's *Logs* tab shows JSON (pino) logs with a `requestId`.
- **Deploys and rollback:** every push to `main` redeploys. *Deployments* lists earlier builds,
  and you can redeploy any of them to roll back. Migrations only move forward, so write them to be
  backward compatible.
- **Scaling:** production runs API replicas on several servers behind an edge load balancer
  (§10.1). Jobs (`JOBS_ENABLED=true`) run only in the main app on Engine 2.
- **Metrics:** `/metrics` answers only requests that don't pass through the proxy. Scrape it from
  a container on the same Docker network (`http://<api-container>:3000/metrics`).
- **Backups:** Atlas continuous backups and point-in-time restore are the financial record. Also
  turn on Coolify's own backup to S3 (*Settings → Backup*) for the Coolify instance.
- **Updates:** keep Ubuntu (`unattended-upgrades`) and Coolify (*Settings → Update*) current. The
  base images are pinned to major versions (`node:22-alpine`, `nginx:1.27-alpine`), so a redeploy
  picks up their patches.

### 10.1 Several servers

The API scales out to more Coolify servers behind a health-checking load balancer on an edge
server, the same layout as the sibling apps (bdlive_pro). A replica or a whole node server can fail,
or be redeployed, without users noticing.

```
 App ─► Cloudflare (proxied) ─► Engine 1: Traefik (TLS) ─► edge-lb:8080 (HAProxy, leastconn, /readyz checks)
                                    │  WireGuard private network 10.90.0.0/24
                                    ├─► Engine 3: api-a 10.90.0.3:4501, api-b :4502
                                    └─► Engine 4: api-a 10.90.0.4:4501, api-b :4502
 Engine 2: main API app (jobs, link-web's API_INTERNAL_URL, rollback target), admin, link-web, Redis
```

| File | Coolify resource | Server |
|---|---|---|
| `backend/Dockerfile` | main API app (jobs on, not in the edge pool) | Engine 2 |
| `docker-compose.coolify.node.yml` | `api-a` + `api-b`, one resource per node server | Engines 3 and 4 |
| `docker-compose.coolify.edge.yml` | `edge-lb`, domain `https://bigbossapi.asadsoft.cloud:8080` | Engine 1 |
| `docker-compose.coolify.redis-forward.yml` | `redis-forward`, Redis on `10.90.0.2:16379` for the replicas | Engine 2 |

- **Private network:** the engines already share the WireGuard mesh `wg0` = `10.90.0.<engine
  number>` (set up for bdlive_pro with its `wg-setup.sh`). `wg show wg0` on any server lists the
  peers. Replicas publish only on that address; BigBoss uses ports 4501/4502 and the edge stats
  port 8474 (the siblings own 4001–4401 and 8404–8464).
- **Redis** stays on Engine 2, with no public port. The main app uses its internal URL
  (`redis://default:PASSWORD@<database uuid>:6379/0`). The replicas reach it through
  `redis-forward` (`docker-compose.coolify.redis-forward.yml`, a socat relay on Engine 2 bound to
  `10.90.0.2:16379` only): `redis://default:PASSWORD@10.90.0.2:16379/0`. Keep the forwarder on
  auto deploy off; redeploying it drops every replica's Redis connection for a moment.
- **Node stacks:** no domains. Environment: `infra/coolify/.env.coolify.node.example`. Every API
  variable must equal the main app's. The compose file fixes `NODE_ENV=production`,
  `TRUST_PROXY=2` (Traefik and edge-lb), `JOBS_ENABLED=false` and `INSTANCE_ID=<NODE_NAME>-a|b`.
  Check from any server: `curl http://10.90.0.3:4501/readyz`.
- **Drain:** on SIGTERM a replica answers 503 on `/readyz` for `SHUTDOWN_DRAIN_SECONDS` (10 on the
  nodes) while still serving, so edge-lb stops routing to it before it closes. `/healthz` stays
  200 throughout.
- **Edge:** environment `infra/coolify/.env.coolify.edge.example`. `http://10.90.0.1:8474/stats`
  (private network only) shows every replica and its check state; `/metrics` there is the
  Prometheus endpoint. edge-lb returns 404 for the API's `/metrics`. For requests that arrived
  through Cloudflare it puts `CF-Connecting-IP` in `X-Forwarded-For`, so rate limits, device
  records and audit rows see the real client. It only trusts that header when the connection came
  from a Cloudflare range (`infra/coolify/edge-lb/cloudflare-ips.lst`; refresh it if Cloudflare
  changes its ranges). `bigboss-edge.asadsoft.cloud` is a second hostname for testing the edge.
- **Cutover and rollback:** `bigbossapi.asadsoft.cloud` is a proxied Cloudflare A record pointing
  at Engine 1 (`201.18.214.52`). To roll back, point it at Engine 2 (`187.127.204.252`): the main
  app keeps its own domain and Traefik route. Sockets reconnect once.
- **Deploys:** auto deploy is on for the main app and both node stacks, and off for the edge. A
  push to `main` rebuilds them at the same moment: expect a minute or two of API errors and
  dropped live rooms. For a release without that, turn auto deploy off on the node stacks and run
  `COOLIFY_URL=… COOLIFY_TOKEN=… infra/coolify/rolling-deploy.sh <node-uuid> <node-uuid> <main-uuid>`,
  which redeploys one resource at a time and waits for it to be healthy.
- **Adding a server:** add it to the WireGuard mesh, create its node stack, append its addresses to
  `API_UPSTREAMS` on the edge resource, and reload HAProxy in place on Engine 1 so open sockets
  are kept (redeploying the edge resets every connection):

  ```sh
  C=$(docker ps -q -f name=edge-lb-<edge-uuid>)
  docker exec $C sh -c 'printf "  server 10_90_0_5_4501 10.90.0.5:4501\n  server 10_90_0_5_4502 10.90.0.5:4502\n" >> /tmp/haproxy.cfg \
    && haproxy -c -q -f /tmp/haproxy.cfg && kill -USR2 1'
  ```
- **Limits:** Redis, the jobs and the edge are single points; losing Engine 1 or Engine 2 is an
  outage, losing a node server is not. MongoDB connections: `maxPoolSize` 50 per process (5
  processes). In-process caches (the top-agencies ranking, 15 s; storage settings) can lag up to
  their TTL on the replicas that didn't make the change.

## 11. Troubleshooting

| Symptom | Likely cause |
|---|---|
| Build fails with `sh: tsc: not found` | The image predates the fix that declares `typescript` in each workspace. Pull the latest `main` and redeploy. Also uncheck *Available at Buildtime* on the backend variables. |
| Container exits with `unable to determine transport target for "pino-pretty"`, or the API accepts any CORS origin | `NODE_ENV` isn't `production` at runtime. Set `NODE_ENV=production` as a runtime-only variable. Don't use `development` to silence Coolify's build warning: the Dockerfiles already install dev dependencies. |
| `Docker Compose file must contain a "services" section` | The Build Pack is set to *Docker Compose*. Switch it to **Dockerfile** (or recreate the app and pick Dockerfile). |
| Deploy fails with `Invalid environment configuration` or `Missing required production configuration` | A required variable is missing or malformed. The log lists each one. |
| Boot hangs ~30 s, then `MongoServerSelectionError` with `tlsv1 alert internal error` / `SSL alert number 80` and `ReplicaSetNoPrimary` | The VPS IP isn't in Atlas *Network Access*. Find it with `curl -4 -s https://ifconfig.me` on the VPS, add it, wait until the entry is *Active*, then redeploy. |
| `MongoServerSelectionError` / authentication failed, with the IP allow-listed | The URI or password is wrong. Use the `mongodb+srv://` string and URL-encode the password. |
| `/readyz` shows `"redis": false` | `REDIS_URL` isn't the **internal** URL, or the password is wrong. |
| 502 / *no available server* | *Ports Exposes* doesn't match the container (3000 for the API, 80 for admin), or the health check is failing. |
| Admin calls `localhost:3000` | `VITE_API_URL` wasn't a build variable, or you restarted instead of redeploying. |
| Browser CORS error from admin | The origin, with exact scheme and no trailing slash, is missing from `CORS_ORIGINS`. |
| Firebase `auth/unauthorized-domain` on admin sign-in | Add `bigbosslive.asadsoft.cloud` to Firebase authorised domains. |
| Rate limits hit everyone at once or client IPs look wrong | `TRUST_PROXY` doesn't match the number of proxies (1 for Traefik, 2 with the Cloudflare proxy). |
| Viewer counts stay at 0 | The LiveKit webhook URL is wrong or signed with a different API key. |
| Build killed (exit 137) | The VPS ran out of memory. Add swap (§2) or a larger plan. |
