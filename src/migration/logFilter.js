'use strict';

const config = require('../../config/contact_log_types.json');
const exportTypes = config.exportTypes;
if (!Array.isArray(exportTypes) || !exportTypes.length || exportTypes.some(type => typeof type !== 'string' || !/^\d+$/.test(type))) {
  throw new Error('contact_log_types.json exportTypes must contain numeric internal type values as strings');
}
const included = new Set(exportTypes);
function logTypeCondition() {
  return { field: { field: 'type' }, op: 'IN', value: { list: exportTypes.map(value => ({ value })) } };
}
function selectedLogConditions() {
  return [logTypeCondition(), 'AND', { field: { field: 'object_type_id' }, op: '=', value: { value: '0' } }];
}
function assertSelectedLogs(rows) {
  if (rows.some(row => !included.has(String(row.type)))) throw new Error('Ontraport returned a log type outside the configured export filter');
}
function selectedJobWhere() {
  return { OR: exportTypes.flatMap(type => [{ payload: { path: ['type'], equals: type } }, { payload: { path: ['type'], equals: Number(type) } }]) };
}
module.exports = { exportTypes, logTypeCondition, selectedLogConditions, assertSelectedLogs, selectedJobWhere };
