import { Queue } from "bullmq";
import { redisConnection } from "../config/redis.js";
import attachRedisErrorAlert from "../utils/bullmqAlerts.js";
import { buildJobOptions, attachQueueDepthAlert } from "./queueDefaults.js";

export const paymentArchivalQueue = redisConnection
  ? new Queue("payment-archival", {
      connection: redisConnection,
      defaultJobOptions: buildJobOptions({
        removeOnComplete: { count: 30 }, // one run per day
        removeOnFail: { count: 100 },
      }),
    })
  : null;

attachRedisErrorAlert(paymentArchivalQueue, "payment-archival-queue");
attachQueueDepthAlert(paymentArchivalQueue, "payment-archival-queue");

if (paymentArchivalQueue && process.env.PAYMENT_ARCHIVE_ENABLED !== "false") {
  // The repeat key is shared through Redis, so replicas register one schedule.
  paymentArchivalQueue
    .add(
      "archive-old-payments",
      {},
      { repeat: { pattern: "0 3 * * *" }, jobId: "payment-archival-daily" },
    )
    .catch((err) => console.error("Failed to schedule payment archival:", err.message));
}
