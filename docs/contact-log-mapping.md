# Verified Ontraport contact-log payload mapping

## Source-side export filter

Only the internal types in `config/contact_log_types.json` → `exportTypes` are now fetched from Ontraport:

| Types | Included events | HubSpot destination |
| --- | --- | --- |
| `0` | Email | Emails |
| `1` | Task | Tasks |
| `3` | Call Logged | Calls |
| `22, 23` | SMS | Notes |
| `33–38, 40, 41` | Conversation | Notes |

Email opens/clicks, Opt Out, Double Opt In, Abuse Complaint, Hard Bounce, visits, voice broadcasts, self-schedule, purchases and other event types are excluded. Both the CSV importer and full-account reader send a `type IN (...)` condition with their Ontraport log queries, including snapshot queries. Filtering occurs before data is downloaded or queued, and returned types are validated. Full-worker claims also exclude previously queued types outside the whitelist. Existing historical successes/errors remain in the database and reports; they are not deleted or converted. Older queued excluded jobs remain in the ledger without being claimed, so historical aggregate queue counts can include them.

The routing reference below retains definitions for historical records and reconciliation; `exportTypes` controls which records are currently eligible. Mapping CSV exports include an `included_in_export` column.

On November 24, 2026, read-only requests retrieved 30 unique email logs, 10 logged calls, 3 completed tasks, 3 SMS logs and 3 conversation logs from the configured Ontraport account, plus object `4` metadata. These small, non-random samples establish field shapes; they are not an audit of all seven million records. Targeted email-open and self-schedule samples returned no records. Their type labels come from metadata, not observed payloads.

The temporary source-sampling utilities, one-off preview script, generated raw samples and development previews have been removed. Use the CSV importer's dry run to prepare current payloads and lookup reports. No activities were created during the original sampling.

## Observed source structure

Every sampled record exposed these fields:

```text
id, contact_id, drip_id, step_num, item_id, status, type, date,
aux_id, blast_id, object_type_id, campaign_id, split_num, vtype,
topic, resource, merge_data, aux_count
```

Values were returned as strings, including IDs, type/status codes and Unix timestamps. Metadata confirms `topic` = Subject, `resource` = Details, `date` = Time, and `item_id` points to a Message (object `7`). A message ID is not a HubSpot activity ID. Source `object_type_id=0` identifies a contact; non-contact logs fail with `UNSUPPORTED_SOURCE_OBJECT` instead of being associated by a coincidentally equal ID.

Sampled emails had `type="0"`, `status="0"`, `vtype="JSON_MERGE"`, a subject in `topic`, and personalized HTML in `resource`. `merge_data` was a JSON string of personalization values; the sampled HTML was already personalized. The importer does not merge it again or fetch the current message template, which might differ from the historical email.

Sampled calls had `type="3"`, `status="7"`, `vtype="PLAIN"`, and call details in `resource`. Some call `merge_data` used `[ox_status_ovrr]`; that metadata is preserved in the call body rather than interpreted as a HubSpot call disposition. Sampled tasks had status `3` Completed. SMS samples had status `1` Received. Conversation samples had status `10` Open: two contact-scoped records are held for missing channel classification, and one is blocked as a non-contact source object. No arbitrary contact association is made for that record.

## Destination mapping

| Source | HubSpot |
| --- | --- |
| `date` Unix seconds | ISO UTC activity timestamp; see task/meeting exceptions below |
| `contact_id` | Resolve through Contact ID mapping to the HubSpot contact record ID |
| Email `topic` | `hs_email_subject` |
| Email HTML `resource` | `hs_email_html` plus a stable source-reference prefix |
| Email plain-text `resource` | `hs_email_text` plus a stable source-reference prefix |
| Email association | `HUBSPOT_DEFINED`, type `198` |
| Other unmapped log events | `hs_note_body` with type/status labels and escaped source JSON |
| Note association | `HUBSPOT_DEFINED`, type `202` |

The log samples do not include sender/recipient addresses or email headers. Those values, HubSpot owners and attachments are not fabricated. Actual addresses can be added only from a separately verified historical source. No extra API lookup is made for each email.

`config/contact_log_types.json` contains an explicit `routing` entry for every known internal source code. Export the mapping with `npm run export:activity-map`; the CSV includes raw source codes, destination object names and contact association IDs.

| Internal source type codes | Destination | Contact association type |
| --- | --- | --- |
| `0, 10, 11, 17, 18, 19, 20` | Emails: email plus open/click/opt-out/opt-in/complaint/bounce events | `198` |
| `3, 9` | Calls: logged calls and voice broadcasts | `194` |
| `1` | Tasks | `204` |
| `32` | Meetings: self-schedule, once actual start/end times are verified | `200` |
| `22, 23` | Notes: SMS history | `202` |
| `33–38, 40, 41` | Notes: conversation history, no channel required | `202` |
| Remaining/unknown types | Notes | `202` |

Source type/status internal values are retained in PostgreSQL and in the detail bodies for non-message events. Generic Link (`2`) and Tracked Link Click (`24`) remain Notes because their source labels do not establish an email channel; they may belong to other channels.

## Status and event classification

Live metadata confirms the full code labels stored in `config/contact_log_types.json`.

| Email status | Native email mapping |
| --- | --- |
| `0` Sent | direction `EMAIL`, status `SENT` |
| `1` Received / `6` Incoming | direction `INCOMING_EMAIL`; omit outbound send status |
| `7` Outgoing | direction `EMAIL`; omit unconfirmed send status |
| `5` Failed | status `FAILED`; omit unconfirmed direction |
| `8` Scheduled | direction `EMAIL`, status `SCHEDULED`; this remains a CRM history object, not an email-send request |
| Other/unknown status | Keep under Emails and omit unconfirmed direction/send status |

All configured email-related types become email activities as requested. Type `0` uses the original subject/body. Other email events use subjects such as `[Ontraport Email Open] ...` and retain their source details in the body. Opens, clicks and consent events are not labeled `SENT`; Hard Bounce uses `BOUNCED`. Each source event remains its own activity; this does not update HubSpot's native open/click analytics for an earlier email. Missing type-0 subjects/bodies produce `INCOMPLETE_EMAIL` for inspection.

Calls map source Incoming/Outgoing to INBOUND/OUTBOUND. Only explicit Completed/Canceled/Failed source statuses set the call status; no call disposition, duration or phone number is invented.

Tasks map Completed (`3`) to `COMPLETED`, and Pending/Scheduled/Rescheduled to `NOT_STARTED`. Unmapped statuses, including Canceled, are held with `UNMAPPED_TASK_STATUS`. HubSpot interprets `hs_timestamp` as a task due date: use verified `date_due` when available. Otherwise the source log time is used as a documented historical-import convention, with an explicit note in the task body. No reminder is added.

Meeting logs require verified `meeting_start_time` and `meeting_end_time`; the log creation date is not assumed to be the meeting start. Missing times produce `MEETING_TIMES_REQUIRED`. Source outcomes are mapped only when explicit. No meeting invitations are sent by this migration.

SMS and conversation logs now route to Notes as requested. They preserve the source details and internal type/status codes and do not require a communication channel. Existing persisted Communications jobs still use their saved object type during reconciliation. To retry earlier FAILED jobs held only for missing channels, use `migration retry --error-code COMMUNICATION_CHANNEL_REQUIRED --reason "Communication logs now map to notes"`, then run the CSV write test again. Reconcile UNCERTAIN writes first; do not replay an uncertain Communication as a new Note.

## Commands

```bash
npm run test:csv-activities -- --file data/Testing_Contact.csv --dry-run
npm run export:activity-map
```

The CSV dry run requires the configured database and both API credentials. It resolves actual HubSpot contact IDs and writes prepared payloads to a report without creating activities. See the [CSV test guide](csv-activity-test.md).

To resolve a held conversation, put verified fields in a local JSON file, for example `data/review/log-123456.json` containing `{"channel_type":"WHATS_APP"}`. Then:

```bash
npm run migration -- enrich-log --log-id 123456 --file data/review/log-123456.json --reason "Channel verified against original conversation"
npm run migration -- retry --log-id 123456 --reason "Verified channel supplied"
```

The same command accepts verified `meeting_start_time`, `meeting_end_time` and `date_due` timestamps, in Unix seconds/milliseconds or timezone-qualified ISO format. It validates the resulting payload, records audit history, and only edits FAILED jobs. Source identity/status fields are protected; existing source values cannot be overwritten. Uncertain writes cannot be enriched or replayed without reconciliation. `refresh-log` replaces the source snapshot, so reapply verified additions after a refresh if needed.

Large sorted queries and large-offset sample queries timed out during inspection; shallow unsorted requests succeeded. The migration reader still uses ordered, bounded ID pagination for correctness. Validate its real-account query latency and configure/resolve source performance before a full continuous run; do not replace it with an unordered cursor that could skip logs.

## Upgrade and recovery

Apply pending Prisma migrations before using the importer. This expansion to six activity types needs no additional database schema change: `activityType` is already persisted as a string. New runs use `MIGRATION_ACTIVITY_MODE=auto` and `HUBSPOT_ACTIVITY_API_VERSION=2026-09`; `notes`/`v3` retains the legacy all-notes behavior. Stop all workers before deploying routing changes so every process uses the same mapping. Each activity object is batched separately, and reconciliation checks the saved activity type. Existing successful jobs are not replayed or converted.

Reference: [HubSpot email properties and contact associations](https://developers.hubspot.com/docs/api-reference/legacy/crm/activities/emails/guide), [Ontraport objects/metadata](https://api.ontraport.com/doc/).

Additional API references: [Calls](https://developers.hubspot.com/docs/api-reference/legacy/crm/activities/calls/guide), [Tasks](https://developers.hubspot.com/docs/api-reference/legacy/crm/activities/tasks/guide), [Meetings](https://developers.hubspot.com/docs/api-reference/legacy/crm/activities/meetings/guide), [Communications](https://developers.hubspot.com/docs/api-reference/legacy/crm/objects/communications/guide).
