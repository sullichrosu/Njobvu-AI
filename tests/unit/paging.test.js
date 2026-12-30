// Client paging helpers (public/js/paging.js) and the views that use them.
const fs = require('fs');
const path = require('path');
const Paging = require('../../public/js/paging');
const { parsePage, paginate, IMAGE_PAGE, LIST_PAGE } = require('../../utils/pagination');

/** Fake fetch backed by utils/pagination, i.e. the same contract as the real server. */
function fakeServer(items, key = 'images', { maxLimit = 500, defaultLimit = 100 } = {}) {
    const calls = [];
    const impl = async (url) => {
        calls.push(url);
        const query = Object.fromEntries(new URL(url, 'http://x').searchParams);
        const page = parsePage(query, { defaultLimit, maxLimit });
        if (page.error) return { ok: false, statusText: 'Bad Request', json: async () => ({ success: false, error: page.error }) };
        const { items: pageItems, ...meta } = paginate(items, page);
        return { ok: true, json: async () => ({ success: true, [key]: pageItems, ...meta }) };
    };
    return { impl, calls };
}

const names = (n) => Array.from({ length: n }, (_, i) => `img_${String(i).padStart(4, '0')}.png`);

describe('utils/pagination', () => {
    it('uses the default page when no parameters are given', () => {
        expect(parsePage({}, IMAGE_PAGE)).toEqual({ limit: 100, offset: 0 });
        expect(parsePage(undefined, LIST_PAGE)).toEqual({ limit: 50, offset: 0 });
    });

    it('caps limit and rejects malformed values', () => {
        expect(parsePage({ limit: '100000' }, IMAGE_PAGE).limit).toBe(500);
        for (const bad of ['0', '-1', 'x', '1.5', '', ' ', ['1', '2']]) {
            expect(parsePage({ limit: bad }, IMAGE_PAGE).error).toMatch(/limit/);
        }
        expect(parsePage({ offset: '-3' }).error).toMatch(/offset/);
    });

    it('reports totals and the next offset', () => {
        expect(paginate(names(5), { limit: 2, offset: 0 })).toMatchObject({ total: 5, nextOffset: 2 });
        expect(paginate(names(5), { limit: 2, offset: 4 })).toMatchObject({ items: ['img_0004.png'], nextOffset: null });
        expect(paginate(names(5), { limit: 2, offset: 9 })).toMatchObject({ items: [], nextOffset: null });
    });
});

describe('Paging.fetchAll', () => {
    it('collects every item one capped page at a time', async () => {
        const { impl, calls } = fakeServer(names(450), 'pipelines', { maxLimit: 200 });
        const all = await Paging.fetchAll('/api/pipelines?kind=pre', 'pipelines', impl);
        expect(all).toEqual(names(450));
        expect(calls).toHaveLength(3);
        expect(calls[0]).toBe('/api/pipelines?kind=pre&offset=0&limit=200');
    });

    it('stops on a non-advancing nextOffset and surfaces server errors', async () => {
        const stuck = async () => ({ ok: true, json: async () => ({ success: true, batches: [1], nextOffset: 0 }) });
        await expect(Paging.fetchAll('/b', 'batches', stuck)).resolves.toEqual([1]);
        const failing = async () => ({ ok: false, json: async () => ({ success: false, error: 'nope' }) });
        await expect(Paging.fetchAll('/b', 'batches', failing)).rejects.toThrow('nope');
    });
});

describe('Paging.ImageCursor', () => {
    it('loads only the page an index falls in and wraps around', async () => {
        const { impl, calls } = fakeServer(names(1234));
        const cursor = new Paging.ImageCursor('/imgs', { pageSize: 100, fetchImpl: impl });
        expect(await cursor.init()).toBe(1234);
        expect(calls).toHaveLength(1);

        expect(await cursor.at(5)).toEqual({ index: 5, name: 'img_0005.png' });
        expect(calls).toHaveLength(1); // same page, cached

        expect(await cursor.at(-1)).toEqual({ index: 1233, name: 'img_1233.png' });
        expect(calls[1]).toBe('/imgs?offset=1200&limit=100');
        expect(await cursor.at(1234)).toEqual({ index: 0, name: 'img_0000.png' });
    });

    it('keeps a bounded number of pages and de-duplicates concurrent loads', async () => {
        const { impl, calls } = fakeServer(names(2000));
        const cursor = new Paging.ImageCursor('/imgs', { pageSize: 100, fetchImpl: impl, keepPages: 2 });
        await cursor.init();
        await Promise.all([cursor.at(150), cursor.at(160), cursor.at(199)]);
        expect(calls).toHaveLength(2);
        await cursor.at(500);
        await cursor.at(900);
        expect(cursor.pages.size).toBeLessThanOrEqual(2);
    });

    it('handles an empty list', async () => {
        const { impl } = fakeServer([]);
        const cursor = new Paging.ImageCursor('/imgs', { fetchImpl: impl });
        expect(await cursor.init()).toBe(0);
        expect(await cursor.at(3)).toEqual({ index: 0, name: null });
    });
});

describe('Paging.renderPager', () => {
    class El {
        constructor(tag) { this.tag = tag; this.children = []; this.listeners = {}; this.textContent = ''; this.ownerDocument = doc; }
        appendChild(c) { this.children.push(c); }
        addEventListener(t, fn) { this.listeners[t] = fn; }
        set textContent(v) { this._t = v; if (v === '') this.children = []; }
        get textContent() { return this._t; }
    }
    const doc = { createElement: (tag) => new El(tag) };

    it('shows the range and disables prev on the first page', () => {
        const box = new El('div');
        const go = jest.fn();
        Paging.renderPager(box, { total: 1234, limit: 24, offset: 0 }, go);
        const [prev, text, next] = box.children;
        expect(text.textContent).toBe(`1–24 of ${(1234).toLocaleString()}`);
        expect(prev.disabled).toBe(true);
        expect(next.disabled).toBe(false);
        next.listeners.click();
        expect(go).toHaveBeenCalledWith(24);
    });

    it('disables next on the last page and renders nothing for a single page', () => {
        const box = new El('div');
        Paging.renderPager(box, { total: 30, limit: 24, offset: 24 }, () => {});
        expect(box.children[1].textContent).toBe('25–30 of 30');
        expect(box.children[2].disabled).toBe(true);
        Paging.renderPager(box, { total: 10, limit: 24, offset: 0 }, () => {});
        expect(box.children).toHaveLength(0);
    });
});

describe('views only fetch image lists a page at a time', () => {
    const root = path.join(__dirname, '..', '..');
    const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
    const pre = read('views', 'settings', 'preprocessingSettings.ejs');
    const inference = read('views', 'inference.ejs');
    const training = read('views', 'training', 'yolovXTrainingSettings.ejs');
    const editorPartial = read('views', 'includes', 'pipelineEditor.ejs');
    const editor = read('public', 'js', 'pipelineEditor.js');

    it('loads paging.js wherever it is used', () => {
        for (const page of [editorPartial, inference, training]) expect(page).toContain('<script src="/js/paging.js"></script>');
        expect(editorPartial.indexOf('<script src="/js/paging.js"></script>'))
            .toBeLessThan(editorPartial.indexOf('<script src="/js/pipelineEditor.js"></script>'));
    });

    it('batch grid renders one page of lazy-loaded server thumbnails', () => {
        expect(pre).toMatch(/Paging\.fetchPage\(\s*`\$\{PREPROCESSING_API\}\/batches\/\$\{encodeURIComponent\(batch\.jobId\)\}\/images`/);
        expect(pre).toMatch(/BATCH_PAGE_SIZE = \d+/);
        const imgs = pre.match(/<img [^>]*>/g) || [];
        expect(imgs.length).toBeGreaterThanOrEqual(2);
        for (const tag of imgs) {
            expect(tag).toContain('loading="lazy"');
            expect(tag).toMatch(/THUMB_PX\)/);
        }
    });

    it('carousels use the image cursor instead of a whole-folder list', () => {
        expect(inference).toMatch(/new Paging\.ImageCursor\(\s*`\/runs\//);
        expect(inference).toMatch(/new Paging\.ImageCursor\(`\$\{runApi\(\)\}\/postprocessed\//);
        expect(inference).not.toMatch(/data\.images\s*=\s*result\.images/);
        expect(inference).toMatch(/thumb\.loading = "lazy"/);
    });

    it('jobs table is paged; dropdowns walk the pages', () => {
        expect(inference).toMatch(/Paging\.fetchPage\(`\$\{runApi\(\)\}\/postprocessed`, offset, JOBS_PAGE_SIZE\)/);
        expect(inference).toMatch(/Paging\.fetchAll\(`\$\{API\}\/pipelines\?kind=post`, "pipelines"\)/);
        expect(editor).toMatch(/Paging\.fetchAll\(`\$\{API\}\/pipelines\?\$\{query\}`, "pipelines"\)/);
        expect(pre).toMatch(/Paging\.fetchAll\(`\$\{PREPROCESSING_API\}\/batches`, "batches"\)/);
        expect(training).toMatch(/Paging\.fetchAll\("\/api\/v2\/projects\/<%= Admin %>\/<%= PName %>\/preprocessing\/batches", "batches"\)/);
    });
});
