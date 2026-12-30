/**
 * Client helpers for the paged pre/post-processing list endpoints
 * ({ <key>: [...], total, limit, offset, nextOffset }; see utils/pagination.js).
 *
 * - Paging.fetchPage(url, offset, limit) -> one page.
 * - Paging.fetchAll(url, key) -> every item, fetched one capped page at a time
 *   (for small metadata lists that feed a dropdown: pipelines, batches).
 * - Paging.renderPager(container, page, onGo) -> "‹ Prev  1–24 of 1,234  Next ›".
 * - new Paging.ImageCursor(listUrl) -> random access by index into a long image list,
 *   loading only the page that index falls in (for one-image-at-a-time carousels).
 */
(function (root, factory) {
    const api = factory();
    if (typeof module === "object" && module.exports) module.exports = api;
    if (root) root.Paging = root.Paging || api;
})(typeof window !== "undefined" ? window : null, function () {
    const LIST_MAX = 200;
    // Stop runaway loops if a server ever reports a bogus nextOffset.
    const MAX_PAGES = 100;

    function withPage(url, offset, limit) {
        const sep = url.includes("?") ? "&" : "?";
        return `${url}${sep}offset=${encodeURIComponent(offset)}&limit=${encodeURIComponent(limit)}`;
    }

    async function fetchPage(url, offset, limit, fetchImpl) {
        const res = await (fetchImpl || fetch)(withPage(url, offset || 0, limit));
        const data = await res.json();
        if (!res.ok || !data.success) throw new Error(data.error || res.statusText || "Request failed");
        return data;
    }

    async function fetchAll(url, key, fetchImpl) {
        const items = [];
        let offset = 0;
        for (let i = 0; i < MAX_PAGES; i++) {
            const data = await fetchPage(url, offset, LIST_MAX, fetchImpl);
            items.push(...(data[key] || []));
            if (data.nextOffset === null || data.nextOffset === undefined || data.nextOffset <= offset) break;
            offset = data.nextOffset;
        }
        return items;
    }

    /** Renders prev/next controls for `page` ({ total, limit, offset }) into `container`. */
    function renderPager(container, page, onGo) {
        container.textContent = "";
        if (!page || page.total <= page.limit) return;
        const doc = container.ownerDocument;
        const first = page.total === 0 ? 0 : page.offset + 1;
        const last = Math.min(page.total, page.offset + page.limit);

        const button = (label, offset, disabled) => {
            const b = doc.createElement("button");
            b.type = "button";
            b.className = "btn btn-sm btn-outline-dark mx-1";
            b.textContent = label;
            b.disabled = disabled;
            b.addEventListener("click", () => onGo(offset));
            return b;
        };
        const text = doc.createElement("span");
        text.className = "small text-muted mx-2";
        text.textContent = `${first.toLocaleString()}–${last.toLocaleString()} of ${page.total.toLocaleString()}`;

        container.appendChild(button("‹ Prev", Math.max(0, page.offset - page.limit), page.offset === 0));
        container.appendChild(text);
        container.appendChild(button("Next ›", page.offset + page.limit, last >= page.total));
    }

    /** Index-addressable view of a paged image-name list; keeps only a few pages cached. */
    class ImageCursor {
        constructor(listUrl, { pageSize = 100, fetchImpl, keepPages = 4 } = {}) {
            this.listUrl = listUrl;
            this.pageSize = pageSize;
            this.fetchImpl = fetchImpl;
            this.keepPages = keepPages;
            this.pages = new Map(); // page number -> names
            this.pending = new Map();
            this.total = 0;
        }

        async init() {
            await this.loadPage(0);
            return this.total;
        }

        async loadPage(n) {
            if (this.pages.has(n)) return this.pages.get(n);
            if (this.pending.has(n)) return this.pending.get(n);
            const promise = fetchPage(this.listUrl, n * this.pageSize, this.pageSize, this.fetchImpl)
                .then((data) => {
                    this.total = data.total;
                    this.pages.set(n, data.images || []);
                    while (this.pages.size > this.keepPages) {
                        // Map keeps insertion order: drop the oldest page that isn't this one.
                        const oldest = [...this.pages.keys()].find((k) => k !== n);
                        this.pages.delete(oldest);
                    }
                    return this.pages.get(n);
                })
                .finally(() => this.pending.delete(n));
            this.pending.set(n, promise);
            return promise;
        }

        /** Wraps `index` into [0, total) and resolves to { index, name }. */
        async at(index) {
            if (!this.total) return { index: 0, name: null };
            const i = ((index % this.total) + this.total) % this.total;
            const names = await this.loadPage(Math.floor(i / this.pageSize));
            return { index: i, name: names[i % this.pageSize] || null };
        }
    }

    return { fetchPage, fetchAll, renderPager, ImageCursor, withPage, LIST_MAX };
});
