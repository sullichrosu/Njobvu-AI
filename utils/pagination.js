/**
 * limit/offset pagination for the pre/post-processing list endpoints.
 *
 * Every list response keeps its original array key (images, batches, jobs, pipelines) so
 * older clients keep working, and adds { total, limit, offset, nextOffset } alongside it.
 * A request without paging parameters gets the first `defaultLimit` items, never the whole
 * folder. A limit above `maxLimit` is capped (the applied value is echoed back as `limit`).
 */

// Image name lists: one entry per file in a folder that can hold 100k+ images.
const IMAGE_PAGE = { defaultLimit: 100, maxLimit: 500 };
// Metadata lists (batches, post-processing jobs, pipelines): small rows, fewer of them.
const LIST_PAGE = { defaultLimit: 50, maxLimit: 200 };

const NON_NEGATIVE_INT = /^\d+$/;
// Far beyond any real list; keeps Number() exact and offset arithmetic safe.
const MAX_OFFSET = 1e9;

function parseIntParam(raw, name, { min, max }) {
    if (typeof raw !== "string" || !NON_NEGATIVE_INT.test(raw.trim())) {
        return { error: `${name} must be a whole number` };
    }
    const value = Number(raw.trim());
    if (value < min) {
        return { error: `${name} must be at least ${min}` };
    }
    return { value: Math.min(value, max) };
}

/**
 * Reads ?limit= and ?offset= from an Express query object.
 * Returns { limit, offset } or { error } (a 400-worthy message).
 */
function parsePage(query, { defaultLimit, maxLimit } = LIST_PAGE) {
    const q = query || {};
    let limit = defaultLimit;
    let offset = 0;

    if (q.limit !== undefined) {
        const parsed = parseIntParam(q.limit, "limit", { min: 1, max: maxLimit });
        if (parsed.error) return parsed;
        limit = parsed.value;
    }
    if (q.offset !== undefined) {
        const parsed = parseIntParam(q.offset, "offset", { min: 0, max: MAX_OFFSET });
        if (parsed.error) return parsed;
        offset = parsed.value;
    }
    return { limit, offset };
}

/** { items, total, limit, offset, nextOffset } for one page of an already-ordered array. */
function paginate(items, { limit, offset }) {
    const total = items.length;
    const pageItems = items.slice(offset, offset + limit);
    const next = offset + pageItems.length;
    return {
        items: pageItems,
        total,
        limit,
        offset,
        nextOffset: next < total ? next : null,
    };
}

/**
 * Parses the page from `req.query`; on a bad parameter sends the 400 itself and returns null.
 */
function pageFromRequest(req, res, options) {
    const page = parsePage(req.query, options);
    if (page.error) {
        res.status(400).json({ success: false, error: page.error });
        return null;
    }
    return page;
}

/** Response body for a page: `{ success, [key]: items, total, limit, offset, nextOffset }`. */
function pageBody(key, items, page) {
    const { items: pageItems, ...meta } = paginate(items, page);
    return { success: true, [key]: pageItems, ...meta };
}

module.exports = { IMAGE_PAGE, LIST_PAGE, parsePage, paginate, pageFromRequest, pageBody };
