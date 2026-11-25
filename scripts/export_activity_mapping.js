'use strict';

const fs = require('node:fs');
const path = require('node:path');
const mapping = require('../config/contact_log_types.json');
const { associationIds } = require('../src/migration/payload');

const rows = [['ontraport_type_value', 'ontraport_type_label', 'included_in_export', 'hubspot_activity_object', 'contact_association_type_id', 'channel', 'required_review']];
for (const [code, label] of Object.entries(mapping.types)) {
  const route = mapping.routing[code] || { activityType: 'notes' };
  const review = route.activityType === 'meetings' ? 'Verified meeting start/end times'
    : route.activityType === 'communications' && !route.channel ? 'Verified SMS/WhatsApp/LinkedIn channel' : '';
  rows.push([code, label, mapping.exportTypes.includes(code), route.activityType, associationIds[route.activityType], route.channel || '', review]);
}
const out = path.resolve('reports/activity-type-mapping.csv');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, rows.map(row => row.map(value => '"' + String(value ?? '').replaceAll('"', '""') + '"').join(',')).join('\r\n') + '\r\n');
console.log(JSON.stringify({ out, mappedTypes: rows.length - 1 }));
