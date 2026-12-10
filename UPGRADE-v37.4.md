# QwertBot v37.4 — VIP eligibility and configurable reward responses

This release builds on v37.3. VIP rewards now require the viewer to have no active VIP. Each configured VIP reward also has editable chat responses, with separate messages for successful grants, ineligible requests, confirmed refunds, and unresolved requests.

## Install

Use the full v37.4 bundle if the full v37.3 release has not been installed. The changed-only bundle is a patch for v37.3; copy its files into the same project paths. Keep your deployment configuration and existing MongoDB data, then restart QwertBot using the usual deployment process.

There are no new package dependencies, environment variables, or OAuth scopes for this update. Chat responses use QwertBot's existing Twitch chat connection. VIP assignment and reward settlement use the broadcaster authorization introduced in v37.2. If those permissions are not connected yet, use **Diagnostics → Twitch OAuth**.

Nothing in the ZIP creates or changes a live Twitch reward until the updated application is deployed and the relevant UI action is saved.

## One active VIP at a time

The rule applies across all QwertBot VIP rewards, regardless of their title, duration, or cost.

| Viewer state | Temporary VIP reward | Permanent VIP reward |
| --- | --- | --- |
| No active VIP and no conflicting unresolved operation | Assign Temporary VIP for the configured duration. | Assign Permanent VIP with no automatic expiry. |
| Active Temporary VIP | Reject and refund. Leave the current expiry unchanged. | Reject and refund. Leave the current Temporary VIP unchanged. |
| Permanent VIP | Reject and refund. Leave the existing VIP unchanged. | Reject and refund. Leave the existing VIP unchanged. |
| VIP removal or an uncertain earlier assignment still needs resolution | Do not assign another VIP while the conflict is unresolved. A known ineligible request is refunded; uncertainty stays visible for recovery. | Same handling. |

A viewer can redeem again after their Temporary VIP expires and its removal finishes, subject to the reward's existing cooldowns and redemption limits. They must make a new redemption; an attempt made while they had VIP does not reserve the next grant.

### Twitch's reward button

Twitch's custom-reward API does not offer a per-viewer eligibility setting based on current VIP membership. The native reward button may remain visible and clickable to an existing VIP. QwertBot enforces this policy by rejecting that request and asking Twitch to refund its Channel Points. The whole reward remains available to other eligible viewers.

The per-viewer-per-stream limit is still available, but it is a stream limit rather than a VIP-expiry rule. This update preserves configured limits and cooldowns.

### Manual controls and recovery

The WebUI's explicit **Extend**, **Make Permanent**, and **Revoke** actions remain available. An administrator can still choose to change a grant manually; an ordinary reward redemption cannot extend or upgrade it.

Duplicate notifications, retries, and restarts do not create a second grant. QwertBot checks current membership and records the eligibility decision. It also keeps grant intervals so a delayed request made during an earlier VIP period can be refunded even when processed after that period has ended. If a very old request predates the retained eligibility history, it is refunded rather than guessed eligible.

Already confirmed or applied operations from an older release are still reconciled to completion. An old prepared extension or upgrade that has not been confirmed or applied is rejected under the new policy. The update does not silently revoke a benefit already delivered by an older version.

The existing **Verify Status**, **Confirm & Fulfill**, **Retry**, and **Reject & Refund** recovery actions remain. A failed status lookup does not prove that a badge is absent, and an unconfirmed badge is not automatically adopted or removed.

## Configure reward responses

Open **Twitch → VIP Manager → Channel Point Rewards**, create or edit a reward, and expand **Chat responses**.

- **Send chat responses for this reward** switches all six outcomes on or off.
- Each outcome has its own editable message. Leave a message blank to silence only that outcome.
- The sample preview renders locally. It never posts a test message to Twitch.
- New rewards start with the default responses enabled.
- Existing rewards that have no saved response settings start with responses off. Edit them and enable responses when ready.

| Response field | When QwertBot can send it |
| --- | --- |
| VIP granted | The VIP grant is recorded and Twitch has confirmed fulfillment of that reward request. The grant must still be current. |
| Already has Temporary VIP | A request was blocked by an existing Temporary VIP and Twitch has confirmed its refund. |
| Already has Permanent VIP | A request was blocked by an existing Permanent VIP and Twitch has confirmed its refund. |
| Other failure, refunded | The request failed or was rejected, and Twitch has confirmed its refund. |
| Needs review | The request needs review and its result has not been confirmed. |
| Refund pending | Cancellation has not yet been confirmed by Twitch. This response must not claim that points have already returned. |

For an ineligible redemption, QwertBot changes the request to canceled on Twitch. It does not announce a completed refund merely because cancellation was attempted. If settlement is unavailable, the recovery queue retains the pending obligation.

### Placeholders

| Placeholder | Meaning |
| --- | --- |
| `{user}` | Twitch login, without `@`. Use `@{user}` to mention the viewer. |
| `{display_name}` | The viewer's display name. |
| `{reward}` | The redeemed reward's title. |
| `{vip_type}` | The requested reward type: `Temporary VIP` or `Permanent VIP`. |
| `{duration}` | The requested duration in readable form, such as `7 days`, or `no automatic expiry`. |
| `{remaining}` | For a Temporary VIP rejection, the blocking grant's remaining time at the eligibility check. |
| `{expires_at}` | The relevant expiry as an explicitly labeled UTC timestamp. For a Temporary VIP rejection, this is the blocking grant's expiry. Permanent VIP has no automatic expiry. |
| `{points}` | The recorded Channel Point cost. |
| `{reason}` | A short explanation of the outcome. Raw Twitch errors and authorization details are not inserted into public chat. |

For example, the success response can be:

```text
@{user}, your {vip_type} is active! Duration: {duration}.
```

A Temporary VIP rejection response can be:

```text
@{user}, you had Temporary VIP when this request was checked ({remaining} remaining then). Please wait for it to expire before redeeming again. Your {points} points were refunded.
```

Use past tense for rejection evidence: a refund may finish later than the eligibility check. If a Permanent VIP reward was blocked by Temporary VIP, `{vip_type}` and `{duration}` still describe the requested Permanent reward, while `{remaining}` and `{expires_at}` describe the blocking Temporary grant.

Templates accept up to 500 Unicode characters, and rendered messages are limited to 500 characters. Line breaks become spaces. Unsupported placeholders are rejected, and slash or dot commands are not sent. Ordinary punctuation and emoji are supported.

### Editing messages while a request is pending

QwertBot saves the response settings with a new redemption. Other template edits apply to new requests; they do not rewrite a response already associated with a pending request. Turning the current reward's response switch off, or clearing the current outcome's text, suppresses a still-unsent response. Switching responses on does not replay historical receipts that were created while responses were off.

Existing saved reward descriptions are preserved. If a reward still uses the old built-in description promising that repeat redemptions extend VIP time, the editor shows a correction hint. Update that description and save it so the text shown on Twitch matches the new policy.

## Chat delivery and resource use

Chat delivery has its own durable queue and status in **Redemptions & Recovery → Chat response delivery**. A failed or uncertain chat message does not undo a grant, block its expiry, or stop a refund.

Each redemption and outcome has a stable delivery identity. Duplicate notifications do not intentionally send the same outcome twice. A confirmed unsent message can be retried with pacing; an unknown send result is held for review instead of blindly resent. Diagnostics can record whether such a delivery was sent or definitely not sent. A confirmed unsent notice is only retried while it remains current and within its delivery window.

Unsent notices have a 15-minute delivery window from the recorded outcome, even if message staging is delayed. Obsolete review/refund-pending notices are suppressed once a request settles, and an outdated success notice is suppressed after its grant expires or changes. Before sending a new success response, QwertBot also checks current Twitch membership; an unsuccessful lookup defers the message. A later confirmed refund can create its own new notice. This prevents a restart from producing a backlog of old success messages.

VIP maintenance continues approximately every 30 seconds, and configured reward queues are recovered approximately every 60 seconds. Chat responses use a separate paced worker. These features do not call Gemini or consume model tokens. If Twitch or the bot's authorization is unavailable, pending obligations remain saved for recovery.

## Verification

`npm run verify` passed all JavaScript syntax checks and all **199 tests** with no failures or skipped tests. The suite includes 74 VIP lifecycle tests, 16 authenticated VIP route tests, 14 response-template tests, 8 chat-sender tests, and 15 UI fixture tests, together with the existing command, authorization, EventSub, recap, lore, and Twitch API coverage.

The new cases cover overlapping temporary/permanent redemptions, unchanged existing expiries, delayed and duplicate requests, historical confirmed operations, independent expiry during a refund review, message snapshots and silencing, confirmed refund wording, failures before and after chat dispatch, replay without duplicate messages, expired delivery reconciliation, current membership before success, and queue fairness. Both admin HTML copies match and all 583 element IDs are unique. Archive checks confirm that applying the changed-only patch to v37.3 reproduces the full v37.4 bundle exactly.

Verification ran with Node.js 24.22.3 in the build workspace. The project's declared deployment range remains Node.js 20–22; this release was not separately executed on those versions. UI behavior was tested using the actual module with DOM fixtures; browser layout was not visually verified.

Twitch and database outcomes were simulated. No live badge, reward, redemption, or chat message was changed during development. After deployment, verify the actual channel connection using a low-cost reward and short duration: grant once, confirm a repeat request is refunded without extending the expiry, and confirm a fresh redemption works after the prior VIP is removed. Use the local preview to check message text before enabling responses on existing rewards.

## Twitch references

- [Custom rewards, reward controls, and redemption status updates](https://dev.twitch.tv/docs/api/reference/channel-points/)
- [VIP membership, assignment, and removal](https://dev.twitch.tv/docs/api/reference/moderation/)
- [Sending and receiving Twitch chat messages](https://dev.twitch.tv/docs/chat/send-receive-messages/)
