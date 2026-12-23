import db from '../config/database.js';
import redis from '../config/redis.js';

class TagService {
    async createTag(tag, stellarAddress) {
        const formattedTag = tag.toLowerCase(); // Case-insensitive storage

        // Check if tag exists
        const existing = await db('stellar_tags').where({ tag: formattedTag }).first();
        if (existing) {
            throw new Error('Tag already exists');
        }

        // Insert new tag with pending status
        const [id] = await db('stellar_tags').insert({
            tag: formattedTag,
            stellar_address: stellarAddress,
            status: 'pending'
        }).returning('id'); // PG requires returning for ID

        return { id, tag: formattedTag, stellarAddress, status: 'pending' };
    }

    async checkAvailability(tag) {
        const formattedTag = tag.toLowerCase();

        const existing = await db('stellar_tags').where({ tag: formattedTag }).first();

        if (!existing) {
            return {
                tag: formattedTag,
                available: true,
                suggestions: []
            };
        }

        // Generate suggestions
        const suggestions = [];
        const base = formattedTag.substring(0, 15); // truncate to allow adding suffix

        // Strategy: Add numbers and common suffixes
        const candidates = [
            `${base}1`,
            `${base}10`,
            `${base}_ng`,
            `${base}_x`,
            `${base}2024`
        ];

        // Check which candidates are available
        // Optimization: checking one by one or in bulk. Bulk is better.
        const taken = await db('stellar_tags')
            .whereIn('tag', candidates)
            .pluck('tag');

        const takenSet = new Set(taken);

        for (const candidate of candidates) {
            if (!takenSet.has(candidate)) {
                suggestions.push(candidate);
                if (suggestions.length >= 3) break; // Limit to 3 suggestions
            }
        }

        return {
            tag: formattedTag,
            available: false,
            suggestions
        };
    }

    async resolveTag(tag) {
        const formattedTag = tag.toLowerCase();
        // Only resolve active tags for payments
        const mapping = await db('stellar_tags').where({ tag: formattedTag, status: 'active' }).first();
        return mapping;
    }

    async confirmTag(tag) {
        const formattedTag = tag.toLowerCase();

        const result = await db('stellar_tags')
            .where({ tag: formattedTag })
            .update({
                status: 'active',
                confirmed_at: db.fn.now(),
                updated_at: db.fn.now()
            })
            .returning('*');

        return result[0];
    }

    async failTag(tag, reason) {
        const formattedTag = tag.toLowerCase();

        const result = await db('stellar_tags')
            .where({ tag: formattedTag })
            .update({
                status: 'failed',
                failure_reason: reason,
                updated_at: db.fn.now()
            })
            .returning('*');

        return result[0];
    }

    async transferTag(tag, fromUserId, recipientTag) {
        const formattedTag = tag.toLowerCase();

        const sender = await db('users').where({ id: fromUserId }).first();
        if (!sender) {
            throw new Error('Not the tag owner');
        }

        const recipient = await db('users').where({ tag: recipientTag }).first();
        if (!recipient) {
            throw new Error('Recipient not found');
        }
        if (recipient.id === sender.id) {
            throw new Error('Cannot transfer tag to yourself');
        }

        // Ownership: the tag is registered to the sender's Stellar address
        const mapping = await db('stellar_tags').where({ tag: formattedTag }).first();
        if (!mapping) {
            throw new Error('Tag not found');
        }
        if (mapping.stellar_address !== sender.address) {
            throw new Error('Not the tag owner');
        }

        // Compare-and-set so a concurrent transfer cannot be silently overwritten
        const updated = await db('stellar_tags')
            .where({ tag: formattedTag, stellar_address: sender.address })
            .update({
                stellar_address: recipient.address,
                updated_at: db.fn.now()
            });
        if (!updated) {
            throw new Error('Not the tag owner');
        }

        return { tag: formattedTag, fromUserId: sender.id, toUserId: recipient.id };
    }

    async searchTags(query) {
        const formattedQuery = query.toLowerCase().trim();

        if (!formattedQuery || formattedQuery.length < 1) {
            return [];
        }

        const cacheKey = `tag_search:${formattedQuery}`;
        const cacheTTL = 300; // 5 minutes

        try {
            // Try to get from cache
            const cached = await redis.get(cacheKey);
            if (cached) {
                return JSON.parse(cached);
            }
        } catch (cacheError) {
            console.warn('Redis cache read error:', cacheError.message);
            // Continue with database query if cache fails
        }

        // Query database for matching tags
        const results = await db('stellar_tags')
            .where('tag', 'like', `${formattedQuery}%`)
            .limit(10)
            .select('id', 'tag', 'stellar_address', 'created_at');

        const formatted = results.map(r => ({
            id: r.id,
            tag: r.tag,
            stellarAddress: r.stellar_address,
            createdAt: r.created_at
        }));

        // Store in cache
        try {
            await redis.setEx(cacheKey, cacheTTL, JSON.stringify(formatted));
        } catch (cacheError) {
            console.warn('Redis cache write error:', cacheError.message);
        }

        return formatted;
    }
}

export default new TagService();
