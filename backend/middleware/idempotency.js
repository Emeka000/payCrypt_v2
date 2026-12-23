import IdempotencyService from '../services/IdempotencyService.js';

/**
 * Middleware to enforce idempotency for critical transactions
 */
export const idempotency = async (req, res, next) => {
    const rawIdempotencyKey =
        req.headers['x-idempotency-key'] || req.headers['idempotency-key'];
    const idempotencyKey =
        typeof rawIdempotencyKey === 'string' ? rawIdempotencyKey.trim() : '';

    if (!idempotencyKey) {
        return res.status(400).json({
            error: 'Idempotency key required',
            message: 'Critical transactions require an X-Idempotency-Key header.'
        });
    }
    if (idempotencyKey.length > 255) {
        return res.status(400).json({
            error: 'Invalid idempotency key',
            message: 'Idempotency keys must not exceed 255 characters.',
        });
    }

    try {
        const record = await IdempotencyService.getRecord(idempotencyKey);

        if (record) {
            if (record.status === 'in-progress') {
                return res.status(409).json({
                    error: 'Conflict',
                    message: 'A request with this idempotency key is already in progress.',
                    retry_after: 5
                });
            }

            if (record.status === 'completed') {
                // Return cached response
                return res.status(record.statusCode || 200).json(record.response);
            }
        }

        // Try to acquire lock
        const locked = await IdempotencyService.setLock(idempotencyKey);
        if (!locked) {
            return res.status(409).json({
                error: 'Conflict',
                message: 'A request with this idempotency key is already in progress.'
            });
        }

        // Override res.json to cache the response automatically
        const originalJson = res.json;
        res.json = function (data) {
            // Only cache successful or client error responses (don't cache 500s maybe?)
            // Actually, standard idempotency caches the response regardless if it's "finished"
            // But usually we only want to cache 2xx and 4xx.
            if (res.statusCode < 500) {
                IdempotencyService.saveResponse(
                    idempotencyKey,
                    data,
                    undefined,
                    res.statusCode
                ).catch(err => {
                    console.error('Failed to cache idempotent response:', err);
                });
            } else {
                // If it's a 500, we probably want to allow retries, so delete the lock
                IdempotencyService.deleteRecord(idempotencyKey).catch(err => {
                    console.error('Failed to release idempotency lock:', err);
                });
            }

            return originalJson.call(this, data);
        };

        next();
    } catch (error) {
        console.error('Idempotency middleware error:', error);
        // Fail open: don't let a Redis outage block traffic. IdempotencyService
        // already degrades gracefully per-call, so this only catches unexpected errors.
        next();
    }
};
