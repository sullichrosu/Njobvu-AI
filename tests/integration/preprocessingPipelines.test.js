// Named pre/post pipelines against a real SQLite project database:
// migration of the legacy single pipeline, CRUD, ownership checks and apply-by-id.
//
// tests/setup.js mocks sqlite3 for every suite; this one needs the real driver so the
// migration and queries run actual SQL.
jest.unmock('sqlite3');

jest.mock('child_process', () => ({
    execFile: jest.fn(),
}));

jest.mock('../../utils/config', () => ({
    default_python_path: '/usr/bin/python3',
}));

const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const express = require('express');
const cookieParser = require('cookie-parser');
const { execFile } = require('child_process');
const { Client } = require('../../queries/client');
const queries = require('../../queries/queries');
const routes = require('../../routes/api/v2/preprocessing');

const ADMIN = 'testuser';
const PROJECT = 'pipelines-project';
const BASE = `/api/v2/projects/${ADMIN}/${PROJECT}/preprocessing`;
const OWNER = ['Username=testuser'];
const STRANGER = ['Username=someone-else'];

function buildApp() {
    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    const p = '/api/v2/projects/:admin/:projectName/preprocessing';
    app.get(p, routes.getPreprocessingPipeline);
    app.put(p, routes.savePreprocessingPipeline);
    app.get(`${p}/pipelines`, routes.listPipelines);
    app.post(`${p}/pipelines`, routes.createPipeline);
    app.get(`${p}/pipelines/:pipelineId`, routes.getPipelineDetail);
    app.patch(`${p}/pipelines/:pipelineId`, routes.updatePipeline);
    app.put(`${p}/pipelines/:pipelineId/steps`, routes.savePipelineSteps);
    app.delete(`${p}/pipelines/:pipelineId`, routes.deletePipeline);
    app.post(`${p}/apply`, routes.applyPreprocessingPipeline);
    app.get(`${p}/batches`, routes.listPreprocessingBatches);
    app.post(`${p}/inference-runs/:runId/apply`, routes.applyPostprocessingToInferenceRun);
    app.get(`${p}/inference-runs/:runId/postprocessed`, routes.listInferenceRunPostprocessing);
    return app;
}

const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
);

let tmpRoot;
let projectPath;
let db;
let app;

// Each test gets its own project folder (and so its own DB + schema memo entry).
beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'njobvu-pipelines-'));
    global.currentPath = tmpRoot + path.sep;
    global.logger = { error: jest.fn(), debug: jest.fn(), info: jest.fn() };
    projectPath = path.join(tmpRoot, 'public', 'projects', `${ADMIN}-${PROJECT}`);
    fs.mkdirSync(path.join(projectPath, 'images'), { recursive: true });
    fs.writeFileSync(path.join(projectPath, 'images', 'a.png'), PNG);
    db = new Client(path.join(projectPath, `${PROJECT}.db`));
    global.projectDbClients = { [projectPath]: db };
    app = buildApp();
    execFile.mockReset();
    execFile.mockImplementation(() => {}); // runner never finishes; tests only inspect the spawn
});

afterEach(() => {
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
});

/** The table layout shipped before named pipelines (no PreprocessingPipelines, no PipelineId). */
async function createLegacySchema() {
    await db.run('CREATE TABLE PreprocessingScripts (ScriptId VARCHAR NOT NULL PRIMARY KEY, Name VARCHAR NOT NULL, FileName VARCHAR NOT NULL, UploadedAt TEXT NOT NULL, PythonPath TEXT DEFAULT NULL)');
    await db.run("CREATE TABLE PreprocessingSteps (StepId VARCHAR NOT NULL PRIMARY KEY, StepType VARCHAR NOT NULL, ScriptId VARCHAR, Enabled INTEGER NOT NULL DEFAULT 1, StepOrder INTEGER NOT NULL, Params TEXT NOT NULL DEFAULT '{}', FOREIGN KEY(ScriptId) REFERENCES PreprocessingScripts(ScriptId))");
}

async function insertLegacyStep(id, type, order, params, enabled = 1) {
    await db.run(
        'INSERT INTO PreprocessingSteps (StepId, StepType, ScriptId, Enabled, StepOrder, Params) VALUES (?, ?, NULL, ?, ?, ?)',
        [id, type, enabled, order, JSON.stringify(params)],
    );
}

async function createPipeline(name, kind, extra = {}) {
    const res = await request(app).post(`${BASE}/pipelines`).set('Cookie', OWNER).send({ name, kind, ...extra });
    expect(res.statusCode).toBe(201);
    return res.body.pipeline;
}

async function saveSteps(pipelineId, steps) {
    const res = await request(app).put(`${BASE}/pipelines/${pipelineId}/steps`).set('Cookie', OWNER).send({ pipeline: steps });
    expect(res.statusCode).toBe(200);
}

function lastManifestSteps() {
    const args = execFile.mock.calls[execFile.mock.calls.length - 1][1];
    return JSON.parse(fs.readFileSync(args[args.indexOf('--manifest') + 1], 'utf8')).steps;
}

function makeInferenceRun(runId) {
    const dir = path.join(projectPath, 'inference', 'logs', runId);
    fs.mkdirSync(path.join(dir, 'images'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'done.log'), '');
    fs.writeFileSync(path.join(dir, 'images', 'det.png'), PNG);
}

// ---------------------------------------------------------------------------------------------
describe('migrating the legacy single pipeline', () => {
    it('moves existing steps into a "Default" pre pipeline without losing order, params or enabled state', async () => {
        await createLegacySchema();
        await insertLegacyStep('legacy-1', 'resize', 0, { width: 320, height: 240 });
        await insertLegacyStep('legacy-2', 'rotate', 1, { angle: 90 }, 0);

        const result = await queries.project.migrateProjectDb(projectPath);
        expect(result).toBeUndefined();

        const pipelines = (await db.all('SELECT * FROM PreprocessingPipelines')).rows;
        expect(pipelines).toHaveLength(1);
        expect(pipelines[0]).toMatchObject({ Name: 'Default', Kind: 'pre' });

        const res = await request(app).get(`${BASE}/pipelines/${pipelines[0].PipelineId}`).set('Cookie', OWNER);
        expect(res.statusCode).toBe(200);
        expect(res.body.steps).toEqual([
            expect.objectContaining({ id: 'legacy-1', type: 'resize', enabled: true, order: 0, params: expect.objectContaining({ width: 320, height: 240 }) }),
            expect.objectContaining({ id: 'legacy-2', type: 'rotate', enabled: false, order: 1, params: expect.objectContaining({ angle: 90 }) }),
        ]);

        // The legacy endpoint still returns the same pipeline for older clients.
        const legacy = await request(app).get(BASE).set('Cookie', OWNER);
        expect(legacy.body.pipelineId).toBe(pipelines[0].PipelineId);
        expect(legacy.body.pipeline.map((s) => s.id)).toEqual(['legacy-1', 'legacy-2']);
    });

    it('is idempotent: running it again creates nothing new', async () => {
        await createLegacySchema();
        await insertLegacyStep('legacy-1', 'resize', 0, {});
        await queries.project.migrateProjectDb(projectPath);
        await queries.project.migrateProjectDb(projectPath);
        await queries.project.ensurePipelineSchema(projectPath);

        expect((await db.all('SELECT * FROM PreprocessingPipelines')).rows).toHaveLength(1);
        expect((await db.all('SELECT * FROM PreprocessingSteps WHERE PipelineId IS NULL')).rows).toHaveLength(0);
    });

    it('creates no pipeline for a project that never had steps', async () => {
        await createLegacySchema();
        await queries.project.migrateProjectDb(projectPath);
        expect((await db.all('SELECT * FROM PreprocessingPipelines')).rows).toHaveLength(0);
    });

    it('migrates lazily on first API use for a database that was never migrated at start-up', async () => {
        await createLegacySchema();
        await insertLegacyStep('legacy-1', 'noise', 0, { amount: 0.1 });

        const res = await request(app).get(`${BASE}/pipelines?kind=pre`).set('Cookie', OWNER);
        expect(res.statusCode).toBe(200);
        expect(res.body.pipelines).toEqual([
            expect.objectContaining({ name: 'Default', kind: 'pre', stepCount: 1, enabledStepCount: 1 }),
        ]);
    });

    it('does not collide with a user pipeline already called "Default"', async () => {
        await queries.project.ensurePipelineSchema(projectPath);
        await db.run("INSERT INTO PreprocessingPipelines VALUES ('p-user', 'default', 'pre', '2026-01-01', '2026-01-01')");
        await insertLegacyStep('stray', 'crop', 0, {});

        await queries.project.ensurePipelineSchema(projectPath);
        const names = (await db.all('SELECT Name FROM PreprocessingPipelines ORDER BY Name')).rows.map((r) => r.Name);
        expect(names).toEqual(['Default (2)', 'default']);
    });
});

// ---------------------------------------------------------------------------------------------
describe('pipeline CRUD', () => {
    it('creates, lists (filtered by kind), renames and deletes pipelines', async () => {
        const pre = await createPipeline('Greyscale', 'pre');
        const post = await createPipeline('Sharpen', 'post');
        expect(pre).toMatchObject({ name: 'Greyscale', kind: 'pre', id: expect.stringMatching(/^[A-Za-z0-9-]+$/) });

        const all = await request(app).get(`${BASE}/pipelines`).set('Cookie', OWNER);
        expect(all.body.pipelines.map((p) => p.name)).toEqual(['Greyscale', 'Sharpen']);
        const onlyPost = await request(app).get(`${BASE}/pipelines?kind=post`).set('Cookie', OWNER);
        expect(onlyPost.body.pipelines).toEqual([expect.objectContaining({ id: post.id, kind: 'post', stepCount: 0 })]);

        const renamed = await request(app).patch(`${BASE}/pipelines/${pre.id}`).set('Cookie', OWNER).send({ name: '  Grey  640 ' });
        expect(renamed.statusCode).toBe(200);
        expect(renamed.body.pipeline).toEqual({ id: pre.id, name: 'Grey 640', kind: 'pre' });

        const del = await request(app).delete(`${BASE}/pipelines/${post.id}`).set('Cookie', OWNER);
        expect(del.statusCode).toBe(200);
        const gone = await request(app).get(`${BASE}/pipelines/${post.id}`).set('Cookie', OWNER);
        expect(gone.statusCode).toBe(404);
    });

    it('validates names and kinds with descriptive 400/409 errors', async () => {
        const first = await createPipeline('Resize', 'pre');

        const cases = [
            [{ name: 'X', kind: 'middle' }, 400, /kind/],
            [{ name: 'X' }, 400, /kind/],
            [{ name: '   ', kind: 'pre' }, 400, /empty/],
            [{ name: 42, kind: 'pre' }, 400, /string/],
            [{ name: 'x'.repeat(101), kind: 'pre' }, 400, /too long/],
            [{ name: 'resize', kind: 'pre' }, 409, /already exists/], // case-insensitive per kind
        ];
        for (const [body, status, error] of cases) {
            const res = await request(app).post(`${BASE}/pipelines`).set('Cookie', OWNER).send(body);
            expect(res.statusCode).toBe(status);
            expect(res.body).toEqual({ success: false, error: expect.stringMatching(error) });
        }

        // Same name is fine for the other kind.
        await createPipeline('Resize', 'post');

        const other = await createPipeline('Other', 'pre');
        const clash = await request(app).patch(`${BASE}/pipelines/${other.id}`).set('Cookie', OWNER).send({ name: 'RESIZE' });
        expect(clash.statusCode).toBe(409);
        const sameName = await request(app).patch(`${BASE}/pipelines/${first.id}`).set('Cookie', OWNER).send({ name: 'Resize' });
        expect(sameName.statusCode).toBe(200);
        const kindChange = await request(app).patch(`${BASE}/pipelines/${first.id}`).set('Cookie', OWNER).send({ name: 'Resize', kind: 'post' });
        expect(kindChange.statusCode).toBe(400);
        expect(kindChange.body.error).toMatch(/kind cannot be changed/);

        const badKindFilter = await request(app).get(`${BASE}/pipelines?kind=all`).set('Cookie', OWNER);
        expect(badKindFilter.statusCode).toBe(400);
    });

    it('returns 400 for malformed ids and 404 for unknown ones', async () => {
        for (const method of ['get', 'patch', 'delete']) {
            const bad = await request(app)[method](`${BASE}/pipelines/not%20an%20id`).set('Cookie', OWNER).send({ name: 'x' });
            expect(bad.statusCode).toBe(400);
            const missing = await request(app)[method](`${BASE}/pipelines/does-not-exist`).set('Cookie', OWNER).send({ name: 'x' });
            expect(missing.statusCode).toBe(404);
        }
        const missingSteps = await request(app).put(`${BASE}/pipelines/does-not-exist/steps`).set('Cookie', OWNER).send({ pipeline: [] });
        expect(missingSteps.statusCode).toBe(404);
    });

    it('saves steps per pipeline, normalized, without touching other pipelines', async () => {
        const a = await createPipeline('A', 'pre');
        const b = await createPipeline('B', 'post');
        await saveSteps(a.id, [{ type: 'resize', enabled: true, params: { width: '100', height: null } }]);
        const aSteps = (await request(app).get(`${BASE}/pipelines/${a.id}`).set('Cookie', OWNER)).body.steps;

        // A client replaying A's step id into B must not steal or collide with it.
        await saveSteps(b.id, [{ id: aSteps[0].id, type: 'rotate', enabled: true, params: { angle: 45 } }]);

        const aAfter = (await request(app).get(`${BASE}/pipelines/${a.id}`).set('Cookie', OWNER)).body.steps;
        const bAfter = (await request(app).get(`${BASE}/pipelines/${b.id}`).set('Cookie', OWNER)).body.steps;
        expect(aAfter).toEqual([expect.objectContaining({ id: aSteps[0].id, type: 'resize', params: expect.objectContaining({ width: 100, height: 640 }) })]);
        expect(bAfter).toEqual([expect.objectContaining({ type: 'rotate', params: expect.objectContaining({ angle: 45 }) })]);
        expect(bAfter[0].id).not.toBe(aSteps[0].id);

        const invalid = await request(app).put(`${BASE}/pipelines/${a.id}/steps`).set('Cookie', OWNER).send({ pipeline: [{ type: 'blur' }] });
        expect(invalid.statusCode).toBe(400);
        expect(invalid.body.error).toMatch(/Unknown step type/);
        const missingBody = await request(app).put(`${BASE}/pipelines/${a.id}/steps`).set('Cookie', OWNER).send({});
        expect(missingBody.statusCode).toBe(400);
    });

    it('duplicates a pipeline (also across kinds) with fresh step ids', async () => {
        const src = await createPipeline('Source', 'pre');
        await saveSteps(src.id, [
            { type: 'crop', enabled: true, params: { top: 10 } },
            { type: 'noise', enabled: false, params: { amount: 0.2 } },
        ]);
        const copy = await createPipeline('Source as post', 'post', { copyFrom: src.id });

        const srcSteps = (await request(app).get(`${BASE}/pipelines/${src.id}`).set('Cookie', OWNER)).body.steps;
        const copySteps = (await request(app).get(`${BASE}/pipelines/${copy.id}`).set('Cookie', OWNER)).body.steps;
        expect(copySteps.map(({ type, enabled, params }) => ({ type, enabled, params })))
            .toEqual(srcSteps.map(({ type, enabled, params }) => ({ type, enabled, params })));
        expect(copySteps.map((s) => s.id)).not.toEqual(expect.arrayContaining([srcSteps[0].id]));

        const badSource = await request(app).post(`${BASE}/pipelines`).set('Cookie', OWNER).send({ name: 'x', kind: 'pre', copyFrom: 'nope' });
        expect(badSource.statusCode).toBe(404);
        const invalidSteps = await request(app).post(`${BASE}/pipelines`).set('Cookie', OWNER).send({ name: 'y', kind: 'pre', pipeline: [{ type: 'blur' }] });
        expect(invalidSteps.statusCode).toBe(400);
        // A rejected create leaves nothing behind.
        const names = (await request(app).get(`${BASE}/pipelines`).set('Cookie', OWNER)).body.pipelines.map((p) => p.name);
        expect(names).toEqual(['Source', 'Source as post']);
    });

    it('deleting a pipeline removes its steps', async () => {
        const p = await createPipeline('Temp', 'pre');
        await saveSteps(p.id, [{ type: 'resize', enabled: true, params: {} }]);
        await request(app).delete(`${BASE}/pipelines/${p.id}`).set('Cookie', OWNER);
        expect((await db.all('SELECT * FROM PreprocessingSteps WHERE PipelineId = ?', [p.id])).rows).toHaveLength(0);
    });

    it('legacy PUT without pipelines creates "Default" and saves into it', async () => {
        const res = await request(app).put(BASE).set('Cookie', OWNER).send({ pipeline: [{ type: 'rotate', enabled: true, params: { angle: 5 } }] });
        expect(res.statusCode).toBe(200);
        const list = (await request(app).get(`${BASE}/pipelines?kind=pre`).set('Cookie', OWNER)).body.pipelines;
        expect(list).toEqual([expect.objectContaining({ id: res.body.pipelineId, name: 'Default', stepCount: 1 })]);

        const bad = await request(app).put(BASE).set('Cookie', OWNER).send({ pipeline: [{ type: 'blur' }] });
        expect(bad.statusCode).toBe(400);
    });
});

// ---------------------------------------------------------------------------------------------
describe('ownership checks', () => {
    it('refuses every pipeline route for a non-owner and touches nothing', async () => {
        const p = await createPipeline('Mine', 'pre');
        makeInferenceRun('run-1');
        const calls = [
            request(app).get(`${BASE}/pipelines`),
            request(app).post(`${BASE}/pipelines`).send({ name: 'theirs', kind: 'pre' }),
            request(app).get(`${BASE}/pipelines/${p.id}`),
            request(app).patch(`${BASE}/pipelines/${p.id}`).send({ name: 'stolen' }),
            request(app).put(`${BASE}/pipelines/${p.id}/steps`).send({ pipeline: [] }),
            request(app).delete(`${BASE}/pipelines/${p.id}`),
            request(app).post(`${BASE}/apply`).send({ pipelineId: p.id }),
            request(app).post(`${BASE}/inference-runs/run-1/apply`).send({ pipelineId: p.id }),
        ];
        for (const call of calls) {
            const res = await call.set('Cookie', STRANGER);
            expect(res.statusCode).toBe(403);
            expect(res.body).toEqual({ success: false, error: 'Not authorized for this project' });
        }
        const anonymous = await request(app).get(`${BASE}/pipelines`);
        expect(anonymous.statusCode).toBe(403);

        const list = (await request(app).get(`${BASE}/pipelines`).set('Cookie', OWNER)).body.pipelines;
        expect(list).toEqual([expect.objectContaining({ id: p.id, name: 'Mine' })]);
        expect(execFile).not.toHaveBeenCalled();
    });

    it('returns 404 for a project that does not exist', async () => {
        const res = await request(app).get(`/api/v2/projects/${ADMIN}/no-such-project/preprocessing/pipelines`).set('Cookie', OWNER);
        expect(res.statusCode).toBe(404);
    });
});

// ---------------------------------------------------------------------------------------------
describe('apply by pipeline id', () => {
    it('runs the requested pre pipeline over project images and records it on the batch', async () => {
        const a = await createPipeline('Rotate only', 'pre');
        const b = await createPipeline('Resize only', 'pre');
        await saveSteps(a.id, [{ type: 'rotate', enabled: true, params: { angle: 30 } }]);
        await saveSteps(b.id, [{ type: 'resize', enabled: true, params: { width: 64, height: 64 } }]);

        const res = await request(app).post(`${BASE}/apply`).set('Cookie', OWNER).send({ pipelineId: b.id, name: 'small' });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({ success: true, jobId: expect.stringMatching(/^\d+$/), pipelineId: b.id });
        expect(lastManifestSteps()).toEqual([expect.objectContaining({ type: 'resize', params: expect.objectContaining({ width: 64 }) })]);
        const args = execFile.mock.calls[0][1];
        expect(args[args.indexOf('--images') + 1]).toBe(path.join(projectPath, 'images'));

        const meta = JSON.parse(fs.readFileSync(path.join(projectPath, 'preprocessing', 'jobs', `${res.body.jobId}-meta.json`), 'utf8'));
        expect(meta).toEqual({ pipelineId: b.id, pipelineName: 'Resize only', name: 'small' });
    });

    it('lists the source pipeline on completed batches', async () => {
        const p = await createPipeline('Batch maker', 'pre');
        await saveSteps(p.id, [{ type: 'rotate', enabled: true, params: { angle: 10 } }]);
        execFile.mockImplementationOnce((cmd, args, cb) => {
            const out = args[args.indexOf('--output') + 1];
            fs.mkdirSync(out, { recursive: true });
            fs.writeFileSync(args[args.indexOf('--status') + 1], JSON.stringify({ state: 'completed', total: 1, processed: 1, skipped: 0 }));
            cb(null, 'ok', '');
        });
        const res = await request(app).post(`${BASE}/apply`).set('Cookie', OWNER).send({ pipelineId: p.id });
        const batches = (await request(app).get(`${BASE}/batches`).set('Cookie', OWNER)).body.batches;
        expect(batches).toEqual([expect.objectContaining({ jobId: res.body.jobId, pipelineId: p.id, pipelineName: 'Batch maker' })]);
    });

    it('falls back to the oldest pre pipeline for clients that send no pipelineId', async () => {
        const first = await createPipeline('First', 'pre');
        const second = await createPipeline('Second', 'pre');
        await saveSteps(first.id, [{ type: 'crop', enabled: true, params: { top: 5 } }]);
        await saveSteps(second.id, [{ type: 'noise', enabled: true, params: {} }]);

        const res = await request(app).post(`${BASE}/apply`).set('Cookie', OWNER).send({});
        expect(res.statusCode).toBe(200);
        expect(res.body.pipelineId).toBe(first.id);
        expect(lastManifestSteps().map((s) => s.type)).toEqual(['crop']);
    });

    it('rejects applying a post pipeline to project images, unknown ids and pipelines with nothing enabled', async () => {
        const post = await createPipeline('Post one', 'post');
        await saveSteps(post.id, [{ type: 'rotate', enabled: true, params: {} }]);
        const disabled = await createPipeline('All off', 'pre');
        await saveSteps(disabled.id, [{ type: 'rotate', enabled: false, params: {} }]);

        const wrongKind = await request(app).post(`${BASE}/apply`).set('Cookie', OWNER).send({ pipelineId: post.id });
        expect(wrongKind.statusCode).toBe(400);
        expect(wrongKind.body.error).toMatch(/post-processing pipeline/);
        const unknown = await request(app).post(`${BASE}/apply`).set('Cookie', OWNER).send({ pipelineId: 'nope' });
        expect(unknown.statusCode).toBe(404);
        const malformed = await request(app).post(`${BASE}/apply`).set('Cookie', OWNER).send({ pipelineId: '../x' });
        expect(malformed.statusCode).toBe(400);
        const nothing = await request(app).post(`${BASE}/apply`).set('Cookie', OWNER).send({ pipelineId: disabled.id });
        expect(nothing.statusCode).toBe(400);
        expect(nothing.body.error).toMatch(/no enabled steps/);
        expect(execFile).not.toHaveBeenCalled();
    });

    it('with no pre pipeline at all, explains that one must be created', async () => {
        const res = await request(app).post(`${BASE}/apply`).set('Cookie', OWNER).send({});
        expect(res.statusCode).toBe(400);
        expect(res.body.error).toMatch(/create one first/);
    });

    it('post-processes an inference run with the requested post pipeline only', async () => {
        makeInferenceRun('run-1');
        const pre = await createPipeline('Pre', 'pre');
        const post = await createPipeline('Denoise', 'post');
        await saveSteps(pre.id, [{ type: 'crop', enabled: true, params: {} }]);
        await saveSteps(post.id, [{ type: 'illumination_normalization', enabled: true, params: {} }]);

        const missingId = await request(app).post(`${BASE}/inference-runs/run-1/apply`).set('Cookie', OWNER).send({});
        expect(missingId.statusCode).toBe(400);
        expect(missingId.body.error).toMatch(/pipelineId is required/);
        const prePipeline = await request(app).post(`${BASE}/inference-runs/run-1/apply`).set('Cookie', OWNER).send({ pipelineId: pre.id });
        expect(prePipeline.statusCode).toBe(400);
        expect(prePipeline.body.error).toMatch(/pre-processing pipeline/);
        expect(execFile).not.toHaveBeenCalled();

        const res = await request(app).post(`${BASE}/inference-runs/run-1/apply`).set('Cookie', OWNER).send({ pipelineId: post.id });
        expect(res.statusCode).toBe(200);
        expect(res.body.pipelineId).toBe(post.id);
        expect(lastManifestSteps().map((s) => s.type)).toEqual(['illumination_normalization']);
        const args = execFile.mock.calls[0][1];
        expect(args[args.indexOf('--images') + 1]).toBe(path.join(projectPath, 'inference', 'logs', 'run-1', 'images'));

        const jobs = (await request(app).get(`${BASE}/inference-runs/run-1/postprocessed`).set('Cookie', OWNER)).body.jobs;
        expect(jobs).toEqual([expect.objectContaining({ jobId: res.body.jobId, pipelineId: post.id, pipelineName: 'Denoise' })]);
    });
});
