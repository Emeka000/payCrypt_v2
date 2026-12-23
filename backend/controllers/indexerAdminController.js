import redis from "../config/redis.js";
import {
  listIndexerDeadLetters,
  replayIndexerDeadLetter,
} from "../services/indexerDeadLetter.js";

const INDEXER_CHAINS = ["base", "lisk", "flow", "u2u"];

export const getIndexerStatus = async (req, res) => {
  try {
    const chains = ["base", "lisk", "flow", "u2u"];
    const status = {};

    for (const chain of chains) {
      const lastIndexedBlockKey = `indexer:lastBlock:${chain}`;
      const lastBlockStr = await redis.get(lastIndexedBlockKey);
      status[chain] = {
        lastIndexedBlock: lastBlockStr ? parseInt(lastBlockStr, 10) : null,
        status: lastBlockStr ? "active" : "pending",
      };
    }

    res.json({
      success: true,
      data: status,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error("Failed to get indexer status:", error);
    res.status(500).json({ error: error.message });
  }
};

export const resetIndexerBlock = async (req, res) => {
  try {
    const { chain } = req.params;

    if (!["base", "lisk", "flow", "u2u"].includes(chain)) {
      return res.status(400).json({ error: "Invalid chain" });
    }

    const lastIndexedBlockKey = `indexer:lastBlock:${chain}`;
    await redis.del(lastIndexedBlockKey);

    res.json({
      success: true,
      message: `Indexer block reset for ${chain}`,
    });
  } catch (error) {
    console.error("Failed to reset indexer:", error);
    res.status(500).json({ error: error.message });
  }
};

export const getIndexerDeadLetters = async (req, res) => {
  try {
    const { chain } = req.query;
    if (chain && !INDEXER_CHAINS.includes(chain)) {
      return res.status(400).json({ error: "Invalid chain" });
    }

    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 50, 1), 100);
    const offset = Math.max(Number.parseInt(req.query.offset, 10) || 0, 0);

    const deadLetters = await listIndexerDeadLetters({ chain, limit, offset });

    res.json({
      success: true,
      data: deadLetters,
      pagination: { limit, offset },
    });
  } catch (error) {
    console.error("Failed to list indexer dead letters:", error);
    res.status(500).json({ error: error.message });
  }
};

export const replayIndexerDeadLetterEvent = async (req, res) => {
  try {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id < 1) {
      return res.status(400).json({ error: "Invalid dead letter id" });
    }

    const result = await replayIndexerDeadLetter(id);

    if (result.status === "not_found") {
      return res.status(404).json({ error: "Dead letter not found" });
    }
    if (result.status === "failed") {
      return res.status(422).json({ success: false, error: result.error });
    }

    res.json({ success: true, message: "Dead letter replayed and removed" });
  } catch (error) {
    console.error("Failed to replay indexer dead letter:", error);
    res.status(500).json({ error: error.message });
  }
};
