/**
 * logger.js  –  Centralized Winston Logger configuration
 *
 * Logs to:
 *  - Console: ISO UTC timestamp, uppercase level, key=value fields
 *  - File (logs/combined.log): all logs
 *  - File (logs/error.log): error-level only logs
 */

const { createLogger, format, transports } = require('winston');
const path = require('path');
const fs = require('fs');

const LOGS_DIR = path.join(__dirname, '..', 'logs');
if (!fs.existsSync(LOGS_DIR)) {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
}

function fieldValue(value) {
  const text = String(value).replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/"/g, '\\"');
  return !text || /\s|"/.test(text) ? `"${text}"` : text;
}

function fields(meta, prefix = '') {
  return Object.entries(meta).flatMap(([key, value]) => {
    if (value === undefined) return [];
    const name = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)) return fields(value, name);
    return [`${name}=${fieldValue(Array.isArray(value) ? value.join(',') : value instanceof Date ? value.toISOString() : value)}`];
  });
}

const customFormat = format.printf(({ timestamp, level, message, ...meta }) => {
  const details = fields(meta);
  const line = String(message).replace(/\r/g, '\\r').replace(/\n/g, '\\n');
  return `${timestamp} [${level.toUpperCase()}] ${line}${details.length ? ` ${details.join(' ')}` : ''}`;
});

const logger = createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: format.combine(
    format.timestamp(),
    format.errors({ stack: true }),
    format.splat(),
    customFormat
  ),
  transports: [
    // Error file transport
    new transports.File({
      filename: path.join(LOGS_DIR, 'error.log'),
      level: 'error',
      maxsize: 10 * 1024 * 1024, // 10MB
      maxFiles: 5,
    }),
    // Combined file transport
    new transports.File({
      filename: path.join(LOGS_DIR, 'combined.log'),
      maxsize: 20 * 1024 * 1024, // 20MB
      maxFiles: 5,
    }),
  ],
});

// Use the same single-line format in the console and both rotated log files.
logger.add(new transports.Console());

module.exports = logger;
