# Transactional email

The player Worker uses the Cloudflare Email Sending binding `EMAIL` with a sender allowlist on `mail.primopoker.club`. The console makes authenticated service calls to the player Worker. Neither the console nor the observer can send mail directly. No SMTP password or third-party sending key is required.

## Sender configuration

Confirm the sending subdomain is ready under Cloudflare Email Service. Keep the managed SPF, DKIM, DMARC and bounce MX records on the subdomain. Root domain mail routing is independent. These sender addresses do not provide inbound support inboxes.

| Local part | Trigger | Recipient |
| --- | --- | --- |
| noreply | Verification request with current password | Current account address |
| security | Password reset request or successful password reset | Verified current address |
| support | Public staff update to a case | Verified case owner who opted in |
| tournaments | Scheduled event starting within 15 minutes | Verified registered entrant who opted in |

The templates include a plain text and branded HTML version. Messages exclude case text, names, event details and tracking pixels. The client supplies no destination, sender, subject or HTML. Verification and reset codes expire after 15 minutes. The application stores only their digests. Repeat requests within 60 seconds reuse the outstanding request. A failed submission invalidates the new code. The application caps attempts at five per address and template each UTC hour. Cloudflare limits and recipient suppression also apply.

The ten-minute cron scans active registrations for upcoming, unpaused events. A one-day guard per player and event prevents duplicate reminders. Notifications are best effort. There is no automatic retry after a suppressed or failed attempt. View support updates and event times in the application even if mail delivery is delayed.

## Deployment and verification

1. Apply additive migration 0017 to staging. Use the release uploader with an approved test recipient for the first staging deployment. Subsequent deployments preserve its destination allowlist and fail closed if it disappears. Keep that address out of repository files and CI logs. The staging subject and body identify the environment.
2. Verify the four senders and restricted destination in Worker settings. Use a synthetic account owned by the tester. Exercise confirmation, password reset, code replay and session revocation. Opt into both preferences and compare a private staff note with a public reply. Register for an event starting just after a ten-minute tick, verify one reminder, cancel and confirm the refund. Disable preferences and revoke test sessions.
3. Check the staging Operations and Costs views, delivery aggregates and access controls. Verify the same module digests before promotion. Production has the sender allowlist and no staging destination restriction. Preserve both the hourly operations schedule and the ten-minute reminder schedule.
4. For recovery, restore matching previous Worker versions and keep the additive D1 tables. Disable the reminder trigger if necessary. Offline recovery keys remain available without the mail binding. Never log a message body, code or recipient while diagnosing delivery.

## Monitoring and cost

Operations and Costs show hourly counters grouped by UTC day, template and outcome for the selected environment. Accepted means the Worker submitted the message. Cloudflare delivery indicates acceptance by the receiving mail server. Only an inbox check can confirm placement. For individual failed deliveries or suppression, use the restricted Cloudflare Email Service dashboard.

The daily usage workflow reads account Email Sending analytics using the existing analytics credential and writes aggregate counts using the D1 credential. It refreshes today and the previous three UTC days to include delayed outcomes. Run `node collector.cjs stage` first when checking credentials. Explicit historical usage imports do not trigger the email sync. Provider delivery totals cover the shared domain in both environments. Never sum the two dashboards.

The email meter uses local accepted counts and estimates competing volume from account submissions or terminal delivery outcomes, whichever is higher per day. An account-wide allowance of 3,000 per month and a default rate of USD 0.35 per additional 1,000 are modeled as `emails` with the override pair `[3000,350]` in USD per million. Reports use UTC calendar months. Subscription cycles, free verified destinations and analytics delays can change actual charges. Compare with issued account invoices. See [Cloudflare pricing](https://developers.cloudflare.com/email-service/platform/pricing/).

Three local errors, blocks or limits in the current and previous UTC hour, or three delivery failures or spam rejections today and yesterday, raise a service alert. Stale email analytics raise a telemetry alert after 36 hours with activity. Inspect the daily workflow and provider status before retrying. No message content or recipient is stored in the counters or CSV exports.
