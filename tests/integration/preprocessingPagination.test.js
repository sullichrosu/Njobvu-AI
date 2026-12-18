// Limits, pagination and thumbnails for every list the pre/post-processing features return.
//
// Runs the real route handlers against real folders on disk (thousands of files), so page
// bounds, the cap, totals and stable ordering are checked end to end. Only the project
// database is mocked (pipeline rows), as in the other pre-processing suites.
jest.mock('../../queries/queries', () => ({
    project: {
        ensurePipelineSchema: jest.fn().mockResolvedValue({ migratedPipelineId: null, migratedSteps: 0 }),
        listPipelines: jest.fn(),
    },
}));

const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const request = require('supertest');
const express = require('express');
const cookieParser = require('cookie-parser');
const queries = require('../../queries/queries');
const {
    listPipelines,
    listPreprocessingBatches,
    listPreprocessingBatchImages,
    getPreprocessingBatchImage,
    listInferenceRunPostprocessing,
    listPostprocessedImages,
    getPostprocessedImage,
} = require('../../routes/api/v2/preprocessing');
const getRunImages = require('../../routes/inference/getRunImages');
const { IMAGE_PAGE, LIST_PAGE } = require('../../utils/pagination');

const API = '/api/v2/projects/testuser/big-project/preprocessing';
const COOKIE = ['Username=testuser'];
const N_IMAGES = 1234; // > max page (500) so the cap and several pages are exercised
const N_BATCHES = 120;
const N_JOBS = 75;
const N_PIPELINES = 260;

function buildApp() {
    const app = express();
    app.use(cookieParser());
    app.get('/api/v2/projects/:admin/:projectName/preprocessing/pipelines', listPipelines);
    app.get('/api/v2/projects/:admin/:projectName/preprocessing/batches', listPreprocessingBatches);
    app.get('/api/v2/projects/:admin/:projectName/preprocessing/batches/:jobId/images', listPreprocessingBatchImages);
    app.get('/api/v2/projects/:admin/:projectName/preprocessing/batches/:jobId/images/:name', getPreprocessingBatchImage);
    app.get('/api/v2/projects/:admin/:projectName/preprocessing/inference-runs/:runId/postprocessed', listInferenceRunPostprocessing);
    app.get('/api/v2/projects/:admin/:projectName/preprocessing/inference-runs/:runId/postprocessed/:jobId/images', listPostprocessedImages);
    app.get('/api/v2/projects/:admin/:projectName/preprocessing/inference-runs/:runId/postprocessed/:jobId/images/:name', getPostprocessedImage);
    app.get('/runs/:runId/images', getRunImages);
    return app;
}

const pad = (n) => String(n).padStart(5, '0');
const imageNames = Array.from({ length: N_IMAGES }, (_, i) => `img_${pad(i)}.png`);

describe('pre/post-processing pagination', () => {
    let app;
    let tmpRoot;
    let cwdSpy;
    let projectPath;
    let pngBytes;
    let bigPng;

    beforeAll(async () => {
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'njobvu-paging-'));
        global.currentPath = tmpRoot + path.sep;
        global.logger = { error: jest.fn(), debug: jest.fn(), info: jest.fn() };
        // routes/inference/getRunImages.js resolves projects from process.cwd().
        cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(tmpRoot);

        projectPath = path.join(tmpRoot, 'public', 'projects', 'testuser-big-project');
        pngBytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#808080' } }).png().toBuffer();
        bigPng = await sharp({ create: { width: 1600, height: 900, channels: 3, background: '#ff0000' } }).png().toBuffer();

        // Originals + one big batch (1234 images, plus non-image noise that must not count).
        const images = path.join(projectPath, 'images');
        const jobs = path.join(projectPath, 'preprocessing', 'jobs');
        const bigBatch = path.join(projectPath, 'preprocessing', 'output', '5000');
        for (const dir of [images, jobs, bigBatch]) fs.mkdirSync(dir, { recursive: true });
        // Written in reverse so the tests prove the server sorts.
        for (const name of [...imageNames].reverse()) {
            fs.writeFileSync(path.join(images, name), pngBytes);
            fs.writeFileSync(path.join(bigBatch, name), pngBytes);
        }
        fs.writeFileSync(path.join(bigBatch, 'transforms.json'), '{}');
        fs.writeFileSync(path.join(bigBatch, '._img_00000.png'), 'mac junk');
        fs.writeFileSync(path.join(images, 'img_00000.txt'), 'label');
        fs.writeFileSync(path.join(bigBatch, 'large.png'), bigPng);
        fs.writeFileSync(path.join(bigBatch, 'broken.png'), 'not really a png');

        // Many small batches.
        for (let i = 0; i < N_BATCHES; i++) {
            const id = String(1000 + i);
            fs.mkdirSync(path.join(projectPath, 'preprocessing', 'output', id), { recursive: true });
            fs.writeFileSync(path.join(jobs, `${id}-status.json`), JSON.stringify({ state: 'completed', processed: 1 }));
        }
        fs.writeFileSync(path.join(jobs, '5000-status.json'), JSON.stringify({ state: 'completed', processed: N_IMAGES }));

        // An inference run with many outputs and many post-processing jobs.
        const runDir = path.join(projectPath, 'inference', 'logs', 'run1');
        fs.mkdirSync(path.join(runDir, 'images'), { recursive: true });
        fs.writeFileSync(path.join(runDir, 'done.log'), '');
        for (const name of imageNames) fs.writeFileSync(path.join(runDir, 'images', name), pngBytes);
        fs.writeFileSync(path.join(runDir, 'root_legacy.jpg'), pngBytes);
        for (let i = 0; i < N_JOBS; i++) {
            const id = String(9000 + i);
            fs.writeFileSync(path.join(jobs, `${id}-meta.json`), JSON.stringify({ kind: 'postprocessing', runId: 'run1' }));
            fs.writeFileSync(path.join(jobs, `${id}-status.json`), JSON.stringify({ state: 'running', total: 1, processed: 0 }));
        }
        const outDir = path.join(runDir, 'postprocessing', '9000');
        fs.mkdirSync(outDir, { recursive: true });
        for (const name of imageNames) fs.writeFileSync(path.join(outDir, name), pngBytes);
        fs.writeFileSync(path.join(jobs, '9000-status.json'), JSON.stringify({ state: 'completed', total: N_IMAGES, processed: N_IMAGES }));

        queries.project.listPipelines.mockImplementation(async () => Array.from({ length: N_PIPELINES }, (_, i) => ({
            PipelineId: `p${pad(i)}`, Name: `Pipeline ${i}`, Kind: 'pre', StepCount: 1, EnabledStepCount: 1,
        })));

        app = buildApp();
    }, 60000);

    afterAll(() => {
        cwdSpy.mockRestore();
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    const get = (url) => request(app).get(url).set('Cookie', COOKIE);

    // Every paged list endpoint: [label, url, array key, expected total, default/max page].
    const LISTS = [
        ['batch images', `${API}/batches/5000/images`, 'images', N_IMAGES + 2, IMAGE_PAGE],
        ['original images', `${API}/batches/original/images`, 'images', N_IMAGES, IMAGE_PAGE],
        ['post-processed images', `${API}/inference-runs/run1/postprocessed/9000/images`, 'images', N_IMAGES, IMAGE_PAGE],
        ['inference run images', '/runs/run1/images?Admin=testuser&PName=big-project', 'images', N_IMAGES + 1, IMAGE_PAGE],
        ['batches', `${API}/batches`, 'batches', N_BATCHES + 1, LIST_PAGE],
        ['post-processing jobs', `${API}/inference-runs/run1/postprocessed`, 'jobs', N_JOBS, LIST_PAGE],
        ['pipelines', `${API}/pipelines?kind=pre`, 'pipelines', N_PIPELINES, LIST_PAGE],
    ];
    const withQuery = (url, q) => `${url}${url.includes('?') ? '&' : '?'}${q}`;

    describe.each(LISTS)('%s', (label, url, key, total, { defaultLimit, maxLimit }) => {
        it('without paging parameters returns the first default-size page and the total', async () => {
            const res = await get(url);
            expect(res.statusCode).toBe(200);
            expect(res.body.success).toBe(true);
            expect(Array.isArray(res.body[key])).toBe(true);
            expect(res.body[key]).toHaveLength(Math.min(defaultLimit, total));
            expect(res.body).toMatchObject({ total, limit: defaultLimit, offset: 0 });
            expect(res.body.nextOffset).toBe(total > defaultLimit ? defaultLimit : null);
        });

        it('caps the page size at the maximum', async () => {
            const res = await get(withQuery(url, `limit=${maxLimit * 10}`));
            expect(res.statusCode).toBe(200);
            expect(res.body.limit).toBe(maxLimit);
            expect(res.body[key]).toHaveLength(Math.min(maxLimit, total));
        });

        it('walks every page without gaps or duplicates and ends with nextOffset null', async () => {
            const seen = [];
            let offset = 0;
            let pages = 0;
            for (;;) {
                const res = await get(withQuery(url, `limit=${maxLimit}&offset=${offset}`));
                expect(res.statusCode).toBe(200);
                expect(res.body.total).toBe(total);
                seen.push(...res.body[key].map((item) => (typeof item === 'string' ? item : item.jobId || item.id)));
                pages++;
                if (res.body.nextOffset === null) break;
                expect(res.body.nextOffset).toBe(offset + res.body[key].length);
                offset = res.body.nextOffset;
            }
            expect(pages).toBe(Math.ceil(total / maxLimit));
            expect(seen).toHaveLength(total);
            expect(new Set(seen).size).toBe(total);
        });

        it('returns a short last page and an empty page past the end', async () => {
            const last = await get(withQuery(url, `limit=7&offset=${total - 3}`));
            expect(last.body[key]).toHaveLength(3);
            expect(last.body.nextOffset).toBeNull();

            const past = await get(withQuery(url, `offset=${total + 50}`));
            expect(past.statusCode).toBe(200);
            expect(past.body[key]).toEqual([]);
            expect(past.body).toMatchObject({ total, offset: total + 50, nextOffset: null });
        });

        it.each([
            ['limit=0'], ['limit=-5'], ['limit=abc'], ['limit=2.5'], ['limit='], ['offset=-1'],
            ['offset=1e3'], ['offset=ten'], ['limit=10&limit=20'],
        ])('rejects %s with 400', async (q) => {
            const res = await get(withQuery(url, q));
            expect(res.statusCode).toBe(400);
            expect(res.body.success).toBe(false);
            expect(res.body.error).toMatch(/limit|offset/);
        });
    });

    it('image pages are sorted by name, so offsets are stable between requests', async () => {
        const a = await get(`${API}/batches/original/images?limit=5&offset=10`);
        expect(a.body.images).toEqual(imageNames.slice(10, 15));
        const b = await get(`${API}/batches/original/images?limit=5&offset=10`);
        expect(b.body.images).toEqual(a.body.images);
    });

    it('counts only real images (no label files, "._" files or transforms.json)', async () => {
        const res = await get(`${API}/batches/5000/images?limit=500&offset=1000`);
        expect(res.body.images).not.toContain('transforms.json');
        expect(res.body.images).not.toContain('._img_00000.png');
        const originals = await get(`${API}/batches/original/images?limit=1`);
        expect(originals.body.total).toBe(N_IMAGES);
    });

    it('still checks ownership and missing folders before paging', async () => {
        const other = await request(app).get(`${API}/batches/5000/images`).set('Cookie', ['Username=someone-else']);
        expect(other.statusCode).toBe(403);
        const missing = await get(`${API}/batches/4242/images?limit=10`);
        expect(missing.statusCode).toBe(404);
        const missingJob = await get(`${API}/inference-runs/run1/postprocessed/9999/images`);
        expect(missingJob.statusCode).toBe(404);
    });

    describe('thumbnails', () => {
        const big = `${API}/batches/5000/images/large.png`;

        it('serves a small WebP that fits the requested box', async () => {
            const res = await get(`${big}?thumb=128`).buffer(true).parse((r, cb) => {
                const chunks = [];
                r.on('data', (c) => chunks.push(c));
                r.on('end', () => cb(null, Buffer.concat(chunks)));
            });
            expect(res.statusCode).toBe(200);
            expect(res.headers['content-type']).toMatch(/image\/webp/);
            const meta = await sharp(res.body).metadata();
            expect(Math.max(meta.width, meta.height)).toBe(128);
            expect(meta.width / meta.height).toBeCloseTo(1600 / 900, 1);
            expect(res.body.length).toBeLessThan(bigPng.length);
        });

        it('defaults to 256px, clamps oversized requests to 512px and never enlarges', async () => {
            const sizeOf = async (url) => {
                const res = await get(url).buffer(true).parse((r, cb) => {
                    const chunks = [];
                    r.on('data', (c) => chunks.push(c));
                    r.on('end', () => cb(null, Buffer.concat(chunks)));
                });
                expect(res.statusCode).toBe(200);
                const meta = await sharp(res.body).metadata();
                return Math.max(meta.width, meta.height);
            };
            expect(await sizeOf(`${big}?thumb=1`)).toBe(256);
            expect(await sizeOf(`${big}?thumb=99999`)).toBe(512);
            expect(await sizeOf(`${API}/batches/5000/images/img_00001.png?thumb=256`)).toBe(4);
            expect(await sizeOf(`${API}/inference-runs/run1/postprocessed/9000/images/img_00001.png?thumb=64`)).toBe(4);
        });

        it('supports conditional requests with an ETag', async () => {
            const first = await get(`${big}?thumb=64`);
            expect(first.headers.etag).toBeDefined();
            const again = await get(`${big}?thumb=64`).set('If-None-Match', first.headers.etag);
            expect(again.statusCode).toBe(304);
            const otherSize = await get(`${big}?thumb=65`).set('If-None-Match', first.headers.etag);
            expect(otherSize.statusCode).toBe(200);
        });

        it('rejects a bad thumb value and reports undecodable images', async () => {
            const bad = await get(`${big}?thumb=huge`);
            expect(bad.statusCode).toBe(400);
            const broken = await get(`${API}/batches/5000/images/broken.png?thumb=64`);
            expect(broken.statusCode).toBe(422);
            // No thumbnail cache validator on the error (Express may still tag the JSON body).
            expect(broken.headers.etag || '').not.toMatch(/^W\/"t/);
            expect(broken.headers['cache-control'] || '').not.toMatch(/max-age=3600/);
        });

        it('serves the full image when no thumbnail is asked for', async () => {
            const res = await get(big);
            expect(res.statusCode).toBe(200);
            expect(res.headers['content-type']).toMatch(/image\/png/);
            expect(Number(res.headers['content-length'])).toBe(bigPng.length);
        });
    });
});
