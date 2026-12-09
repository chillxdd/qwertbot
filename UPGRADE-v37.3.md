# QwertBot v37.3 — Permanent VIP rewards and redemption recovery

This release builds on v37.2. It adds Permanent VIP rewards, manual Permanent VIP grants, and an explicit verification and confirmation flow for redemptions whose assignment result is uncertain. Existing temporary rewards retain their configured durations.

## Install

Use the full v37.3 bundle if v37.2 has not been installed. The changed-only bundle is a patch for the full v37.2 release; copy its files into the same project paths. Keep your deployment configuration and MongoDB data, then restart QwertBot using the normal deployment process.

There are no additional dependencies or OAuth scopes beyond v37.2. If the broadcaster has not yet authorized VIP and reward management, use **Diagnostics → Twitch OAuth** to reconnect the broadcaster. Twitch requires `channel:manage:vips` to manage VIPs and `channel:manage:redemptions` to manage these rewards and their redemption outcomes.

No current VIPs need to be imported. QwertBot records new grants as they happen. The saved database is the source of the temporary/permanent distinction; Twitch's VIP list contains current membership, not an expiry or a permanence flag.

## Create a Permanent VIP reward

Open **Twitch → VIP Manager → Channel Point Rewards → Create VIP Reward**. Choose **Permanent VIP**, set the title, Channel Point cost, description, and any cooldown or redemption limits, then save. Create the reward through QwertBot so the same Twitch application can fulfill or cancel its requests.

The VIP type choices are:

| VIP type | Result |
| --- | --- |
| Temporary VIP | A timed grant. Configure a whole number of minutes, hours, days, or weeks, from 1 minute to 365 days per grant or extension. |
| Permanent VIP | No automatic expiry. Duration fields are not used. It remains VIP until manually removed. |

The same type choices are available for a manual VIP grant in the WebUI. **Make Permanent** converts an active temporary VIP without requiring a redemption. These remain WebUI controls; no VIP-management chat command is introduced.

### What happens when a reward is redeemed

| Current viewer state | Temporary VIP reward | Permanent VIP reward |
| --- | --- | --- |
| Not a VIP | Grant VIP and start the duration after confirmed assignment. | Grant VIP and save it without an expiry. |
| QwertBot-managed Temporary VIP | Add the duration to the remaining time. | Convert the existing badge to Permanent VIP and remove the expiry. |
| Permanent VIP | Reject the unnecessary redemption and refund its points. | Reject the unnecessary redemption and refund its points. |

VIPs without a confirmed QwertBot grant record have no tracked expiry and are treated as Permanent VIPs for automatic-expiry purposes. The UI explains that the grant history is unknown. Their existence does not prove that an earlier uncertain QwertBot request succeeded. QwertBot does not add a timer to such a badge through an ordinary redemption.

Permanent VIPs are excluded from automatic expiry. **Revoke** is still an explicit WebUI action. A pending or uncertain removal must be resolved before the badge can be treated as a new grant.

QwertBot saves the reward's VIP type and duration with each redemption. Editing a reward does not change entitlements already redeemed, including older requests discovered after downtime. Duplicate event deliveries and repeated recovery attempts do not grant a second badge or extend a duration twice.

When an enabled reward's type or duration changes, QwertBot first pauses new redemptions on Twitch, then saves the new entitlement and publishes the matching reward settings before resuming. An unconfirmed pause leaves the previous entitlement intact. A failed save after pausing leaves the reward paused so its displayed offer and granted benefit cannot diverge during an interrupted edit; refresh and edit the same reward to recover.

## Recover an uncertain redemption

Open **Twitch → VIP Manager → Redemptions & Recovery**, then select **Recovery queue · Needs attention** to focus on unresolved requests.

The queue distinguishes these facts:

- The viewer's **current VIP membership on Twitch**: present, absent, or unknown because a check failed.
- The **current Twitch redemption status**: unfulfilled, fulfilled, canceled, or unknown.
- **When the status was checked**, the reward entitlement, and QwertBot's explanation of the unresolved step.

Seeing a badge proves current membership. It does not prove which request, person, or application granted it. That is why an uncertain assignment requires an explicit confirmation before QwertBot takes responsibility for its expiry or fulfills its redemption.

### Verify Status

**Verify Status** fetches current membership and the exact redemption from Twitch. It records the results for the queue without granting, removing, fulfilling, or refunding anything on Twitch. A failed lookup is shown as **Unknown**, never as a confirmed absence.

### Confirm & Fulfill

For an uncertain assignment with a current badge and an unfulfilled request, **Confirm & Fulfill** lets the authenticated WebUI user confirm that the badge belongs to this redemption. For a manual grant, the equivalent action is **Confirm VIP**.

Confirmation requires verification from within the previous five minutes and checks Twitch again when submitted. If the viewer, redemption, or saved grant has changed, the action is refused with an explanation. A temporary grant recovered this way gets its full configured duration from the confirmation; a permanent grant has no expiry. QwertBot saves the grant before it tries to fulfill the redemption. If confirmation is refused, the UI refreshes the recorded evidence and available actions while keeping the explanation visible.

The confirmation decision and time are recorded. Dashboard authentication is a shared session in this project, so the audit identifies an authenticated WebUI confirmation rather than claiming to know an individual moderator's Twitch identity.

### Retry

Use **Retry** when a check confirms that the viewer currently has no VIP badge after an uncertain assignment, or when a known grant/refund only needs its pending settlement retried. The server rechecks the current state. A retry cannot automatically adopt a badge with uncertain ownership or apply a confirmed duration twice.

### Reject & Refund

Use **Reject & Refund** to cancel an unfulfilled request that has not already been applied as a confirmed grant. An unconfirmed existing badge is left in place; refunding points does not establish ownership of it. A manual request instead has **Close Request**, because there are no Channel Points to refund.

Refunds are marked complete only after Twitch confirms cancellation. If Twitch cannot confirm the result, the obligation stays pending for recovery. If a request was already fulfilled on Twitch, Twitch's API does not allow changing it back to canceled; the queue shows that limitation instead of claiming a refund happened.

Verification also reconciles obsolete review records when Twitch has already canceled or fulfilled the request and it is safe to close the record. An unconfirmed badge or a replacement grant is left unchanged. This releases a viewer's controls when an already-settled request was the only thing blocking them.

## Recovery and persistence

Grant application and reward fulfillment are separate durable steps. If a temporary-to-permanent upgrade is canceled before fulfillment, QwertBot restores the preceding temporary expiry when the grant still belongs to that operation. Cancellation of a newly assigned grant removes only that confirmed grant. A newer or conflicting grant is left for review rather than overwritten.

Permanent VIPs, temporary expiries, recovery evidence, and pending obligations survive restarts in MongoDB. Keep the existing database when deploying this update.

The background cadence remains the same: maintenance approximately every 30 seconds and recovery scans of configured rewards approximately every 60 seconds. The new verification checks run when requested from the UI. Permanent VIPs do not introduce separate expiry checks against Twitch. None of these features uses Gemini or consumes model tokens.

If QwertBot is stopped or Twitch authorization/network access is unavailable, it cannot perform Twitch actions until service resumes. Pending work remains visible and is retried according to the existing recovery rules.

## Verification

`npm run verify` passed all JavaScript syntax checks and all **147 tests**. The suite includes 53 VIP lifecycle tests, 13 authenticated VIP route tests, and 9 UI tests, along with the existing Twitch API, EventSub, authorization, command, recap, and lore coverage.

The new cases cover permanent grants and upgrades, cancellation rollback, absence of automatic permanent expiry, paused-edit failure recovery, explicit removal across a restart, unknown Twitch results, verification freshness, confirmation replay, replaced-grant conflicts, and recovery after a failed database checkpoint. UI checks cover the actual module's form payloads, duration visibility and validation, escaped viewer names, permissions, explicit confirmation, and refreshed evidence after a refused action. Both admin HTML copies match and have no duplicate element IDs.

Verification ran with Node.js 24.22.3 in the build workspace. The project retains its existing declared deployment range of Node.js 20–22; this release was not separately executed on those versions. UI behavior was tested with DOM fixtures; browser layout was not visually verified.

Automated tests simulate Twitch and database outcomes; they do not create a real reward, grant a real badge, or spend/refund Channel Points. After deploying, use a low-cost reward and a short temporary duration to verify the complete flow with the channel's actual authorization before setting the normal reward costs.

## Twitch references

- [VIP membership, assignment, and removal](https://dev.twitch.tv/docs/api/reference/moderation/)
- [Custom rewards and redemption status updates](https://dev.twitch.tv/docs/api/reference/channel-points/)
- [Channel Points EventSub notifications](https://dev.twitch.tv/docs/eventsub/reference/channel-points/)
