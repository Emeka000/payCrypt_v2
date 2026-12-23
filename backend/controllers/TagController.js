import TagService from '../services/TagService.js';
import WebhookService, { WEBHOOK_EVENTS } from '../services/WebhookService.js';
import Joi from 'joi';

const tagSchema = Joi.object({
    tag: Joi.string()
        .pattern(/^[a-zA-Z0-9_]{3,20}$/)
        .required()
        .messages({
            'string.pattern.base': 'Tag must be alphanumeric with underscores, 3-20 characters long'
        }),
    stellarAddress: Joi.string().length(56).required() // Basic length check for Stellar address
});

class TagController {
    async create(req, res) {
        try {
            const { error, value } = tagSchema.validate(req.body);
            if (error) {
                return res.status(400).json({ status: 'error', message: error.details[0].message });
            }

            const result = await TagService.createTag(value.tag, value.stellarAddress);

            res.status(201).json({
                status: 'success',
                data: result
            });
        } catch (error) {
            if (error.message === 'Tag already exists') {
                return res.status(409).json({ status: 'error', message: error.message });
            }
            console.error('Create Tag Error:', error);
            res.status(500).json({ status: 'error', message: 'Internal server error' });
        }
    }

    async check(req, res) {
        try {
            const { tag } = req.params;

            // Basic validation
            if (!/^[a-zA-Z0-9_]{3,20}$/.test(tag)) {
                return res.status(400).json({
                    status: 'error',
                    message: 'Tag must be alphanumeric with underscores, 3-20 characters long'
                });
            }

            const result = await TagService.checkAvailability(tag);

            res.status(200).json(result);
        } catch (error) {
            console.error('Check Tag Error:', error);
            res.status(500).json({ status: 'error', message: 'Internal server error' });
        }
    }

    async resolve(req, res) {
        try {
            const { tag } = req.params;
            // Basic validation for param
            if (!/^[a-zA-Z0-9_@]{3,21}$/.test(tag)) { // loose check to allow optional @
                return res.status(400).json({ status: 'error', message: 'Invalid tag format' });
            }

            // Remove @ if present
            const cleanTag = tag.startsWith('@') ? tag.slice(1) : tag;

            const mapping = await TagService.resolveTag(cleanTag);

            if (!mapping) {
                return res.status(404).json({ status: 'error', message: 'Tag not found' });
            }

            res.status(200).json({
                status: 'success',
                data: mapping
            });
        } catch (error) {
            console.error('Resolve Tag Error:', error);
            res.status(500).json({ status: 'error', message: 'Internal server error' });
        }
    }

    async transfer(req, res) {
        try {
            const { tag } = req.params;
            const { recipientTag } = req.body || {};

            const cleanTag = tag.startsWith('@') ? tag.slice(1) : tag;
            if (!/^[a-zA-Z0-9_]{3,20}$/.test(cleanTag)) {
                return res.status(400).json({
                    status: 'error',
                    message: 'Tag must be alphanumeric with underscores, 3-20 characters long'
                });
            }

            const cleanRecipient = typeof recipientTag === 'string' && recipientTag.startsWith('@')
                ? recipientTag.slice(1)
                : recipientTag;
            if (typeof cleanRecipient !== 'string' || !/^[a-zA-Z0-9_]{3,20}$/.test(cleanRecipient)) {
                return res.status(400).json({ status: 'error', message: 'Invalid recipient tag' });
            }

            const result = await TagService.transferTag(cleanTag, req.user.id, cleanRecipient);

            const transferredAt = new Date().toISOString();
            const eventData = {
                tag: result.tag,
                fromUserId: result.fromUserId,
                toUserId: result.toUserId,
                transferredAt
            };
            // Webhook failures must not turn a committed transfer into a 500
            for (const userId of [result.fromUserId, result.toUserId]) {
                WebhookService.dispatch(WEBHOOK_EVENTS.TAG_TRANSFERRED, eventData, userId)
                    .catch((err) => console.error('Tag Transfer Webhook Error:', err));
            }

            res.status(200).json({
                status: 'success',
                data: { tag: result.tag, transferredAt }
            });
        } catch (error) {
            const statusByMessage = {
                'Tag not found': 404,
                'Recipient not found': 404,
                'Not the tag owner': 403,
                'Cannot transfer tag to yourself': 400
            };
            if (statusByMessage[error.message]) {
                return res.status(statusByMessage[error.message]).json({ status: 'error', message: error.message });
            }
            console.error('Transfer Tag Error:', error);
            res.status(500).json({ status: 'error', message: 'Internal server error' });
        }
    }

    async search(req, res) {
        try {
            const { q } = req.query;

            if (!q || typeof q !== 'string') {
                return res.status(400).json({
                    status: 'error',
                    message: 'Search query parameter "q" is required'
                });
            }

            if (q.length < 1) {
                return res.status(400).json({
                    status: 'error',
                    message: 'Search query must be at least 1 character'
                });
            }

            const results = await TagService.searchTags(q);

            res.status(200).json({
                status: 'success',
                data: results
            });
        } catch (error) {
            console.error('Search Tags Error:', error);
            res.status(500).json({ status: 'error', message: 'Internal server error' });
        }
    }
}

export default new TagController();
