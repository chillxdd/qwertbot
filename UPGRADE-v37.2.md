# QwertBot v37.2 — VIP rewards and Diagnostics connections

This release builds on the complete v37.1 contextual lore learning bundle. It adds temporary Twitch VIPs, QwertBot-created Channel Points VIP rewards, durable redemption/refund handling, and a reorganized Diagnostics navigation.

## Install

1. Back up your current application files and database using your usual process.
2. If your code already matches v37.1, extract the changed-only ZIP over the application root, preserving the folders. Otherwise use the complete v37.2 bundle.
3. Keep your existing environment variables and MongoDB database. No new npm dependency is required.
4. Restart or redeploy QwertBot, then refresh the WebUI. Existing command, recap, and lore settings remain in the same database.
5. Open **Diagnostics → Twitch OAuth** and authorize the broadcaster again. The new permissions are `channel:manage:vips` and `channel:manage:redemptions`. Twitch requires the channel owner's authorization for these operations. The bot's moderator role alone cannot grant them.

YouTube OAuth controls are now under **Diagnostics → YouTube OAuth**. The move does not require new YouTube permissions. The existing subsystem controls and chat-discovery action remain available there. Runtime health, preflight, quota controls, and logs are under **Diagnostics → Health**.

## Create a VIP reward

Open **Twitch → VIP Manager → Channel Point Rewards → Create VIP Reward**. Set the reward title, Channel Points cost, description, and VIP duration. Optional settings include the redemption cooldown, total redemptions per stream, and redemptions per viewer per stream. Rewards can be edited, disabled, or paused from this screen.

Create the reward through QwertBot so Twitch associates it with QwertBot's application. Twitch permits an application to fulfill or cancel requests only for rewards that application created. An existing reward created in Twitch's dashboard or another application cannot be taken over for automatic refunds; create a QwertBot replacement instead.

Rewards always use Twitch's request queue. QwertBot does not immediately fulfill a redemption before assigning VIP. The viewer who redeems the reward receives VIP; text input cannot nominate a different account.

## Durations

Use a positive whole number with **minutes**, **hours**, **days**, or **weeks**. Each configured duration or extension must be between **1 minute and 365 days**. Examples:

| Setting | Elapsed duration |
| --- | --- |
| 30 minutes | 30 minutes |
| 24 hours | 1 day |
| 7 days | 168 hours |
| 4 weeks | 28 days |
| 365 days | 8,760 hours |

These are elapsed durations, not calendar months. Expiry is stored as an absolute UTC timestamp and displayed in the browser's local timezone. The first duration starts when the assignment succeeds. Another successful redemption adds its duration to the viewer's remaining managed VIP time. Repeated delivery of the same redemption does not add time twice.

The expiry worker runs independently of the stream and recap system. It checks about every 30 seconds while the bot is running and processes overdue work after a restart. If the bot is stopped, authorization is unavailable, or Twitch is unreachable, removal cannot occur until the bot can successfully contact Twitch again.

## Manage VIPs and requests

The **VIPs** view shows managed temporary VIPs and existing VIPs. It supports manual temporary grants, extensions, revocation, and **Make Permanent** for managed temporary VIPs. These are authenticated WebUI actions; no VIP-management chat command is added. Existing VIPs are protected and are not automatically put on expiry timers. Use **Make Permanent** in this UI to stop a managed VIP's expiry.

The **Redemption History** view shows confirmed outcomes and unresolved work. A successful grant is followed by fulfillment. A definite assignment failure, such as no free VIP slot or an ineligible viewer, is followed by cancellation/refund. QwertBot records the refund as complete only when Twitch confirms cancellation.

Temporary transport and rate-limit failures are retained for recovery. If Twitch may have accepted a mutation but its result cannot be established safely, the item remains pending or requires review. Inspect the displayed explanation before retrying or rejecting it. A connection error is not reported as a confirmed grant or refund.

Permanent or preexisting VIPs do not become temporary through a redemption. Their VIP status is protected; requests that cannot provide the configured temporary benefit are rejected/refunded instead.

## Reliability and verification

VIP work uses persistent MongoDB records and the existing runtime ownership controls. Work is saved before the webhook is acknowledged and does not depend on the recap inbox's stream-age rules. Expiry, extensions, and moderator controls are serialized to avoid competing timers. Unfulfilled requests for configured QwertBot rewards are reconciled after downtime.

Validation for this bundle: `npm run verify` passed all JavaScript syntax checks and all **106 tests** (49 existing tests plus 57 new tests). The focused UI DOM/control smoke also passed, including navigation, payloads, validation, permission gating, escaped names, and pending-operation messages. Validation ran with Node.js 24.22.3 in the build workspace; the project retains its existing declared deployment range of Node.js 20–22. Browser rendering was not verified because the available browser engine could not be installed.

Run `npm run verify` to repeat the syntax checks and test suite in your deployment environment. The VIP tests use simulated Twitch responses and persistent-store fixtures. They do not create a live reward, grant a real VIP, or spend/refund any real Channel Points. After deployment and broadcaster reauthorization, verify the complete flow with a low-cost reward and a short duration before enabling your normal reward.

This release uses Twitch API calls and database work only for VIP management. It does not add Gemini requests or token usage.

## Twitch references

- [VIP API and authorization](https://dev.twitch.tv/docs/api/reference/moderation/)
- [Custom rewards and redemption status](https://dev.twitch.tv/docs/api/reference/channel-points/)
- [Channel Points EventSub notifications](https://dev.twitch.tv/docs/eventsub/reference/channel-points/)
