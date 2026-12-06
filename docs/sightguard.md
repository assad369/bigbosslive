# SightGuard moderation

BigBoss Live sends user content to SightGuard, our self-hosted moderation platform, and acts on
its verdicts. Nothing is sent until `SIGHTGUARD_ENABLED=true`.

## What is checked

Uploads go from the app straight to R2, so the API never sees the bytes. Images are checked
**by URL** when the URL is saved, and SightGuard fetches them from the public bucket URL.
Profile and room fields are only checked when they change.

Avatars may be animated GIFs (`UPLOAD_KINDS.avatar`). The URL is sent as is, so the
SightGuard `avatar` policy must accept `image/gif`: because avatars fail closed, a GIF the
service can't read is refused instead of published.

| Where | Channel (SightGuard policy) | When rejected | When SightGuard is down |
|---|---|---|---|
| Avatar (`PATCH /v1/me`) | `avatar` | 422 `content_rejected` | **refused**: 503 `moderation_unavailable` (fail closed) |
| Live cover and background (`POST /v1/live`, `PATCH /v1/live/:id`) | `live_cover` | refused | **refused** |
| Feed post images | `post_image` | refused | allowed |
| DM images | `chat_media` | refused | allowed |
| Feed post videos | `post_video` (async) | post removed after the check. **Off for now** (`SIGHTGUARD_VIDEO_ENABLED=false`): uploaded videos aren't sent | allowed |
| Live chat | `live_chat` | refused | allowed (time budget `SIGHTGUARD_CHAT_TIMEOUT_MS`) |
| Live title | `live_title` | refused | allowed |
| Feed post text and comments | `post_text`, `comment` | refused | allowed |
| Private messages | `private_chat` | refused | allowed |
| Display name (signup and edits) and bio | `username`, `bio` | refused | allowed |
| Live video, on-screen text and speech | `live_stream` | see below | stream continues |

The local word filter (`modules/moderation`) still runs first. Live tags get the word filter only.

A fail-closed check (avatar, live cover) that SightGuard refuses outright, for example over a
revoked key or a missing scope, is treated like an outage: 503, and an error in the logs.

A `review` decision publishes the content right away. If a moderator later rejects it in the
SightGuard review queue, the `review.completed` webhook undoes it:

- posts, comments, DMs and live chat messages are removed
- an avatar, live cover or live title is reset, but only if it is still the one that was checked
- a display name is reset to `Boss<shortId>` and a bio is cleared
- the author is notified

Undoing works because every check sends a content ref as metadata, which SightGuard echoes back
on the webhook.

## Phone numbers in chats

Admins choose in Settings → Moderation whether phone numbers may be sent in private messages
(`moderation.phoneNumbersInboxEnabled`, on by default) and in live chat
(`phoneNumbersLiveEnabled`, off by default), from which level (`phoneNumbersMinLevel`), and which
roles skip the level (`phoneNumbersExemptRoles`: staff by their token's admin role, and platform
moderators). The same rules (`modules/moderation/phone-sharing.ts`) apply in both checks:

- the local word filter lets a number through when the sender may share one there, and refuses
  it with 422 `contact_number_not_allowed` and the reason otherwise;
- SightGuard's `text.contact_info` flags phone numbers and e-mails alike. Its rejection is
  overridden only when `text.contact_info` is the sole rejecting reason, every flagged span is a
  phone number (6 or more digits, ASCII or Bengali) and the text holds no e-mail. Otherwise it
  stays `content_rejected`.

Links, messenger handles and e-mails are refused whatever the rules. Every other field (names,
bios, titles, posts, comments) still refuses numbers.

Keep the SightGuard policy for `contact_info` on `private_chat` and `live_chat` at **reject**.
At review, a message with a number is published and still lands in the review queue, where a
moderator's reject would remove it despite the admin's rules.

## Live streams

Live-stream supervision is **off in production for now**: no LiveKit connection is set up in
SightGuard, so `SIGHTGUARD_LIVEKIT_CONNECTION_ID` is unset, as in the sibling apps. Live chat,
titles and covers are still checked. To turn it on, do setup step 3 and set the variable. The
agent is billed by LiveKit Cloud as a participant.

Going live registers the LiveKit room with SightGuard, and ending the live unregisters it. Both
calls run as `sightguard.live` jobs with retries, so they never block or fail a live.
SightGuard's live agent joins as a hidden subscriber and escalates according to the
`live_stream` policy.

| SightGuard action | BigBoss effect |
|---|---|
| `warn` | in-room notice to the participant, plus an inbox notification |
| `mute_track` | camera off (visual or on-screen text) or microphone off (speech), enforced on the SFU. A seated guest's seat flag is set too. |
| `remove_participant` | the participant is removed and banned from that host's rooms for 30 minutes. If it is the host, the live is ended instead. |
| `end_room` | the live ends with reason `moderation`. It also bans the user, but only with `SIGHTGUARD_AUTO_BAN=true` and `recommendBan` set. A redelivery after the live already ended still applies the ban. |

During a PK battle, the opponent's video is forwarded into the room. A violation by the
opponent is applied to the opponent's own live.

Automatic bans are off by default, so a moderator confirms every ban. Staff accounts are never
auto-banned. Every automated action is in the audit log under `adminId: system`.

## Setup

SightGuard runs at `https://sightguard-api.asadsoft.cloud`. Everything below can also be done
through its admin API (`/auth/login`, then `/admin/tenants/:id/projects`, `/admin/projects/:id/keys`,
`/webhooks` and `/livekit`).

1. In the SightGuard dashboard, create the project **BigBoss Live** (slug `bigbosslive`) and an
   API key with the scopes `moderate:image`, `moderate:text` and `live:write`. Add
   `moderate:video` only when you turn on `SIGHTGUARD_VIDEO_ENABLED`.
2. Under **Webhooks**, add `https://bigbossapi.asadsoft.cloud/v1/webhooks/sightguard` with the events
   `live.violation`, `video.completed` and `review.completed`. Copy the signing secret.
3. Optional, for live-stream supervision: under **LiveKit**, add the LiveKit project with the same URL, key and secret as `LIVEKIT_*`.
   - Set the room pattern to `^bb_[A-Za-z0-9]+_[0-9]+$`.
   - Leave auto-monitor **off**: BigBoss registers its rooms itself, and the pattern keeps other
     apps' rooms on a shared LiveKit project out.
   - Copy the connection id.
4. The bucket's public URL (`S3_PUBLIC_BASE_URL` or Settings → Storage) must be reachable from
   the SightGuard servers, because SightGuard downloads images and videos from there.
5. Set these on every API and worker replica:
   ```
   SIGHTGUARD_ENABLED=true
   SIGHTGUARD_API_URL=https://sightguard-api.asadsoft.cloud
   SIGHTGUARD_API_KEY=sg_live_…
   SIGHTGUARD_WEBHOOK_SECRET=whsec_…
   SIGHTGUARD_LIVEKIT_CONNECTION_ID=lkc_…   # optional: unset = live streams unsupervised
   SIGHTGUARD_VIDEO_ENABLED=false   # uploaded-video checks; true needs moderate:video on the key
   ```
   Optional: `SIGHTGUARD_CHAT_TIMEOUT_MS` (default 300) and `SIGHTGUARD_AUTO_BAN` (default false).
   Set them as runtime variables, not build variables, so the secrets stay out of the image.
6. `post_text` has no built-in SightGuard default: set it to the `standard` preset under
   Policies. The other channels work with their defaults.
7. Tune thresholds per channel in the SightGuard dashboard (Policies). Changes apply within
   seconds, with no deploy.

The server refuses to boot when `SIGHTGUARD_ENABLED=true` but the URL, key or secret is missing.

## Updating the SDK

The SDK is vendored as `backend/vendor/sightguard-sdk-<version>.tgz`, so Docker builds need no
private registry. To update it:

1. In the SightGuard repo, run
   `pnpm --filter @sightguard/sdk build && pnpm --filter @sightguard/sdk pack --pack-destination <bigbosslive>/backend/vendor`.
2. From the BigBoss repo root, run `npm install ./backend/vendor/sightguard-sdk-<version>.tgz -w backend`.
3. Delete the old tarball.
