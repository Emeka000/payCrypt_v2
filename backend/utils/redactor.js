// Substring match (lowercased key includes field). Issue #1134: extended with the
// PII columns found in the audit (see docs/SECURITY.md, "PII Inventory").
const DEFAULT_REDACT_FIELDS = [
  'password', 'token', 'secret', 'sendersecret', 'additionalsecrets', 'additionalsigningkeys', 'authorization', 'cookie', 'x-api-key', 'apiKey', 'accessToken', 'refreshToken', 'cvv', 'ssn',
  // Contact & identity
  'email', 'phone', 'address', 'first_name', 'firstname', 'last_name', 'lastname', 'full_name', 'fullname',
  'date_of_birth', 'dateofbirth',
  // Financial identity
  'bvn', 'account_number', 'accountnumber', 'account_name', 'accountname', 'document_number', 'documentnumber',
];

// Exact key match only. These are too short for substring matching
// ('nin' would match 'running', 'dob' would match unrelated keys).
const DEFAULT_REDACT_EXACT_KEYS = ['nin', 'dob'];

function getRedactFields() {
  const envFields = process.env.LOG_REDACT_FIELDS;
  if (!envFields) return DEFAULT_REDACT_FIELDS;
  const custom = envFields.split(',').map(f => f.trim().toLowerCase()).filter(Boolean);
  return [...new Set([...DEFAULT_REDACT_FIELDS, ...custom])];
}

function isSensitiveField(key) {
  const lowerKey = key.toLowerCase();
  if (DEFAULT_REDACT_EXACT_KEYS.includes(lowerKey)) return true;
  const redactFields = getRedactFields();
  return redactFields.some(field => lowerKey.includes(field));
}

// Strips the query string (which can carry tokens, e.g. cancel-deletion?token=)
// and keeps only the path for logs and error reports.
function sanitizeUrl(url) {
  if (typeof url !== 'string') return url;
  const idx = url.indexOf('?');
  return idx === -1 ? url : url.substring(0, idx) + '?[REDACTED]';
}

function sanitizeValue(value) {
  return '[REDACTED]';
}

function sanitizeHeaders(headers) {
  if (!headers || typeof headers !== 'object') return {};
  const result = {};
  for (const [key, value] of Object.entries(headers)) {
    if (isSensitiveField(key)) {
      result[key] = sanitizeValue(value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

function sanitizeBody(body, depth = 0, maxDepth = 10) {
  if (!body || typeof body !== 'object') return body;
  if (depth >= maxDepth) return '[MAX_DEPTH]';
  // Arrays are recursed into: PII inside e.g. { recipients: [{ email }] } must not pass through.
  if (Array.isArray(body)) return body.map(item => sanitizeBody(item, depth + 1, maxDepth));
  const result = {};
  for (const [key, value] of Object.entries(body)) {
    if (isSensitiveField(key)) {
      result[key] = sanitizeValue(value);
    } else if (value && typeof value === 'object') {
      result[key] = sanitizeBody(value, depth + 1, maxDepth);
    } else {
      result[key] = value;
    }
  }
  return result;
}

function resolveBodyForLog(req, maxSize = 10000) {
  const body = req.body;
  if (!body || (typeof body === 'object' && Object.keys(body).length === 0)) {
    return undefined;
  }
  const sanitized = sanitizeBody(body);
  const str = JSON.stringify(sanitized);
  if (str.length > maxSize) {
    return str.substring(0, maxSize) + '...[TRUNCATED]';
  }
  return sanitized;
}

export { sanitizeHeaders, sanitizeBody, sanitizeUrl, resolveBodyForLog, getRedactFields, isSensitiveField };
