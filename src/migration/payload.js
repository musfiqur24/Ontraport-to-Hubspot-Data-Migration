'use strict';

const { randomUUID } = require('node:crypto');
const { timestampFor } = require('./source');
const { MigrationError } = require('./api');
const mapping = require('../../config/contact_log_types.json');

const sourceMarker = (run, logId) => `<p>Ontraport migration ${run.sourceAccountId}:${logId}</p>`;
const textMarker = (run, logId) => `Ontraport migration ${run.sourceAccountId}:${logId}\n`;
const escape = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const associationIds = { emails: 198, calls: 194, tasks: 204, meetings: 200, communications: 81, notes: 202 };
const bodyFields = { notes: ['hs_note_body'], emails: ['hs_email_html', 'hs_email_text'], calls: ['hs_call_body'],
  tasks: ['hs_task_body'], meetings: ['hs_meeting_body'], communications: ['hs_communication_body'] };
const lookup = (object, key) => Object.hasOwn(object, key) ? object[key] : undefined;
const typeLabel = row => lookup(mapping.types, String(row.type)) || `Unknown type ${row.type ?? '(missing)'}`;
const statusLabel = row => lookup(mapping.statuses, String(row.status)) || `Unknown status ${row.status ?? '(missing)'}`;

function detailBody(run, job) {
  return sourceMarker(run, job.sourceLogId) + `<p>${escape(typeLabel(job.payload))} (type=${escape(job.payload.type)}) — ${escape(statusLabel(job.payload))} (status=${escape(job.payload.status)})</p>`
    + `<pre>${escape(JSON.stringify(job.payload, null, 2))}</pre>`;
}

function inputFor(type, properties, job, contactId) {
  return { activityType: type, input: { properties, objectWriteTraceId: `${job.id}-${randomUUID()}`,
    associations: [{ to: { id: String(contactId) }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: associationIds[type] }] }],
  } };
}

function buildNote(run, job, contactId) {
  const body = detailBody(run, job);
  if (body.length > 65536) throw new MigrationError('INVALID_LOG', 'Note exceeds HubSpot body limit');
  return inputFor('notes', { hs_timestamp: timestampFor(job.payload, run.dateField), hs_note_body: body }, job, contactId).input;
}

const emailStatus = {
  '0': { hs_email_direction: 'EMAIL', hs_email_status: 'SENT' },
  '1': { hs_email_direction: 'INCOMING_EMAIL' },
  '5': { hs_email_status: 'FAILED' },
  '6': { hs_email_direction: 'INCOMING_EMAIL' },
  '7': { hs_email_direction: 'EMAIL' },
  '8': { hs_email_direction: 'EMAIL', hs_email_status: 'SCHEDULED' },
};

function activityPath(run, type, action) {
  if (!lookup(associationIds, type)) throw new Error('Unsupported activity object type');
  const version = run.activityApiVersion || 'v3';
  if (!['v3', '2026-09'].includes(version)) throw new Error('Unsupported activity API version');
  return `${version === 'v3' ? '/crm/v3/objects' : '/crm/objects/2026-09'}/${type}/${action}`;
}

function communicationChannel(row, route) {
  if (route.channel) return route.channel;
  if (['SMS', 'WHATS_APP', 'LINKEDIN_MESSAGE'].includes(row.channel_type)) return row.channel_type;
  let merge = row.merge_data;
  if (typeof merge === 'string') { try { merge = JSON.parse(merge); } catch { merge = {}; } }
  const channelId = row.channel_id ?? merge?.['{{channel_id}}'];
  const channel = channelId === undefined ? undefined : lookup(mapping.communicationChannelsById || {}, String(channelId));
  if (!channel) throw new MigrationError('COMMUNICATION_CHANNEL_REQUIRED', 'Map the verified source channel ID in communicationChannelsById or set a verified channel on this source-type route');
  return channel;
}

function buildActivity(run, job, contactId) {
  const row = job.payload;
  if (row.object_type_id !== undefined && String(row.object_type_id) !== '0') {
    throw new MigrationError('UNSUPPORTED_SOURCE_OBJECT', 'Log belongs to a non-contact source object');
  }
  const route = run.activityMode === 'auto' ? lookup(mapping.routing, String(row.type)) || { activityType: 'notes' } : { activityType: 'notes' };
  const type = route.activityType;
  if (!lookup(associationIds, type)) throw new MigrationError('INVALID_ACTIVITY_MAPPING', 'Unknown destination activity type in contact_log_types.json');
  if (type === 'notes') return { activityType: 'notes', input: buildNote(run, job, contactId) };
  const timestamp = timestampFor(row, run.dateField);
  const properties = { hs_timestamp: timestamp };
  if (type === 'emails') {
    const actualEmail = String(row.type) === '0';
    if (actualEmail && (typeof row.topic !== 'string' || !row.topic.trim() || typeof row.resource !== 'string' || !row.resource.trim())) {
      throw new MigrationError('INCOMPLETE_EMAIL', 'Email requires source topic and resource; do not invent missing content');
    }
    if (actualEmail) {
      Object.assign(properties, lookup(emailStatus, String(row.status)) || {});
      properties.hs_email_subject = row.topic;
      // Sampled JSON_MERGE HTML is already personalized. Never merge it again.
      if (/<\/?[A-Za-z][^>]*>/.test(row.resource)) properties.hs_email_html = sourceMarker(run, job.sourceLogId) + row.resource;
      else properties.hs_email_text = textMarker(run, job.sourceLogId) + row.resource;
    } else {
      // Group all email events under Emails without calling opens/clicks SENT.
      properties.hs_email_subject = `[Ontraport ${typeLabel(row)}]${row.topic ? ` ${row.topic}` : ''}`;
      properties.hs_email_html = detailBody(run, job);
      if (String(row.type) === '20') properties.hs_email_status = 'BOUNCED';
    }
  } else if (type === 'calls') {
    properties.hs_call_title = row.topic || typeLabel(row);
    properties.hs_call_body = detailBody(run, job);
    const status = lookup({ '3': 'COMPLETED', '4': 'CANCELED', '5': 'FAILED' }, String(row.status));
    const direction = lookup({ '6': 'INBOUND', '7': 'OUTBOUND' }, String(row.status));
    if (status) properties.hs_call_status = status;
    if (direction) properties.hs_call_direction = direction;
  } else if (type === 'tasks') {
    const status = lookup({ '2': 'NOT_STARTED', '3': 'COMPLETED', '4': 'DEFERRED', '8': 'NOT_STARTED', '9': 'NOT_STARTED' }, String(row.status));
    if (!status) throw new MigrationError('UNMAPPED_TASK_STATUS', 'Task status has no verified HubSpot equivalent; review rather than invent completion');
    properties.hs_task_subject = row.topic || 'Ontraport task';
    properties.hs_task_status = status;
    properties.hs_task_type = 'TODO';
    // HubSpot treats hs_timestamp as due date, unlike other activity objects.
    if (row.date_due) properties.hs_timestamp = timestampFor(row, 'date_due');
    properties.hs_task_body = detailBody(run, job) + (!row.date_due ? '<p>Migration note: original due date was not present; source log time is used as the task due date.</p>' : '');
  } else if (type === 'communications') {
    const channel = communicationChannel(row, route);
    if (!['SMS', 'WHATS_APP', 'LINKEDIN_MESSAGE'].includes(channel)) throw new MigrationError('INVALID_COMMUNICATION_CHANNEL', 'HubSpot requires SMS, WHATS_APP or LINKEDIN_MESSAGE');
    properties.hs_communication_channel_type = channel;
    properties.hs_communication_logged_from = 'CRM';
    properties.hs_communication_body = textMarker(run, job.sourceLogId) + `${typeLabel(row)} (type=${row.type}), ${statusLabel(row)} (status=${row.status})\n`
      + `${row.topic || ''}\n${row.resource || ''}\n\nSource details:\n${JSON.stringify(row, null, 2)}`;
  } else if (type === 'meetings') {
    // A self-schedule log's date is not necessarily the actual meeting time.
    if (!row.meeting_start_time || !row.meeting_end_time) throw new MigrationError('MEETING_TIMES_REQUIRED', 'Provide verified meeting_start_time and meeting_end_time before creating a native meeting');
    const start = timestampFor(row, 'meeting_start_time'), end = timestampFor(row, 'meeting_end_time');
    if (new Date(end) < new Date(start)) throw new MigrationError('INVALID_MEETING_TIMES', 'Meeting ends before it starts');
    Object.assign(properties, { hs_timestamp: start, hs_meeting_start_time: start, hs_meeting_end_time: end,
      hs_meeting_title: row.topic || 'Ontraport meeting', hs_meeting_body: detailBody(run, job) });
    const outcome = lookup({ '3': 'COMPLETED', '4': 'CANCELED', '8': 'SCHEDULED', '9': 'RESCHEDULED' }, String(row.status));
    if (outcome) properties.hs_meeting_outcome = outcome;
  }
  return inputFor(type, properties, job, contactId);
}

function activityTypeFor(run, row) {
  return run.activityMode === 'auto' ? lookup(mapping.routing, String(row.type))?.activityType || 'notes' : 'notes';
}

function reconciliationProperties(type) {
  const fields = lookup(bodyFields, type);
  if (!fields) throw new Error('Unsupported activity type for reconciliation');
  return fields;
}

function matchesSource(run, job, result, type = job.activityType || 'notes') {
  const p = result.properties || {};
  return reconciliationProperties(type).some(field => p[field]?.startsWith(sourceMarker(run, job.sourceLogId))
    || p[field]?.startsWith(textMarker(run, job.sourceLogId)));
}

module.exports = { buildNote, buildActivity, activityTypeFor, sourceMarker, textMarker, activityPath, matchesSource, reconciliationProperties, associationIds };
