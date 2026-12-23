import * as Sentry from "@sentry/node";
import { sanitizeBody, sanitizeHeaders, sanitizeUrl } from "../utils/redactor.js";

const numericEnv = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : fallback;
};

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const scrubText = (text) => (typeof text === "string" ? text.replace(EMAIL_PATTERN, "[REDACTED_EMAIL]") : text);

// Issue #1134: last line of defence before an event leaves the process.
// Sentry's own PII defaults are off, but explicit contexts, request data,
// user objects and free-text exception messages can still carry PII.
export function scrubSentryEvent(event) {
  event.message = scrubText(event.message);
  for (const exception of event.exception?.values ?? []) {
    exception.value = scrubText(exception.value);
  }
  if (event.request) {
    event.request.url = sanitizeUrl(event.request.url);
    event.request.query_string = undefined;
    event.request.cookies = undefined;
    event.request.headers = sanitizeHeaders(event.request.headers);
    event.request.data = sanitizeBody(event.request.data);
  }
  if (event.contexts) {
    for (const [name, context] of Object.entries(event.contexts)) {
      event.contexts[name] = sanitizeBody(context);
    }
  }
  if (event.extra) event.extra = sanitizeBody(event.extra);
  if (event.user) event.user = { id: event.user.id };
  return event;
}

export function initSentry() {
  const production = process.env.NODE_ENV === "production";
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.NODE_ENV || "development",
    integrations: [Sentry.expressIntegration()],
    beforeSend: scrubSentryEvent,
    tracesSampleRate: numericEnv("SENTRY_TRACES_SAMPLE_RATE", production ? 0.1 : 1),
    profilesSampleRate: numericEnv("SENTRY_PROFILES_SAMPLE_RATE", production ? 0.1 : 1),
  });
}

export function withSentrySpan(name, op, callback, attributes = {}) {
  return Sentry.startSpan({ name, op, attributes }, async (span) => {
    try {
      return await callback();
    } catch (error) {
      span?.setStatus({ code: 2 });
      Sentry.captureException(error);
      throw error;
    }
  });
}

export function instrumentRedisClient(client, clientName = "redis") {
  for (const method of ["get", "set", "setEx", "del", "publish"]) {
    if (typeof client[method] !== "function") continue;
    const original = client[method].bind(client);
    client[method] = (...args) => withSentrySpan(
      `Redis ${method}`,
      "db.redis",
      () => original(...args),
      { "db.system": "redis", "db.operation": method, "redis.client": clientName },
    );
  }
  return client;
}

export function instrumentBullWorker(worker, queueName) {
  const spans = new Map();
  worker.on("active", (job) => {
    spans.set(String(job.id), Sentry.startInactiveSpan({
      name: `BullMQ ${queueName}`,
      op: "queue.process",
      attributes: {
        "messaging.system": "bullmq",
        "messaging.destination.name": queueName,
        "messaging.message.id": String(job.id),
      },
    }));
  });
  const finish = (job, error) => {
    const span = spans.get(String(job?.id));
    if (!span) return;
    if (error) span.setStatus({ code: 2 });
    span.end();
    spans.delete(String(job.id));
  };
  worker.on("completed", (job) => finish(job));
  worker.on("failed", (job, error) => finish(job, error));
  return worker;
}

