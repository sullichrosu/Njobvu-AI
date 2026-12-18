// Regression tests for the built-in pre-processing step parameters (no OpenCV needed).
//
// Bugs these pin down:
// - An emptied/invalid <input type="number"> (resize width/height, pad sides) reached
//   run_pipeline.py as null and `int(None)` failed the whole job.
// - "Apply to All Images" ran the last *saved* pipeline, so slider edits made since the last
//   Save were silently ignored (a new rotate/crop/pad step ran with all-zero defaults).
// They also guard against the UI schema, the server schema and the runner drifting apart.
const fs = require('fs');
const path = require('path');
const { BUILTIN_STEP_SCHEMAS, normalizeStepParams, defaultStepParams } = require('../../utils/preprocessingSteps');

const ROOT = path.join(__dirname, '..', '..');
const VIEW = fs.readFileSync(path.join(ROOT, 'views', 'settings', 'preprocessingSettings.ejs'), 'utf8');
// The step editor (STEP_TYPES, renderPipeline) is shared by the pre- and post-processing pages.
const EDITOR_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pipelineEditor.js'), 'utf8');
const RUNNER = fs.readFileSync(path.join(ROOT, 'controllers', 'preprocessing', 'run_pipeline.py'), 'utf8');

/** STEP_TYPES exported by the shared editor (public/js/pipelineEditor.js). */
function uiStepTypes() {
    return require('../../public/js/pipelineEditor').STEP_TYPES;
}

/** Text of the `{ ... }` block that starts at the first `{` at or after `start`. */
function blockAt(source, start) {
    let depth = 0;
    let i = source.indexOf('{', start);
    const open = i;
    for (; i < source.length; i++) {
        if (source[i] === '{') depth++;
        if (source[i] === '}' && --depth === 0) break;
    }
    return source.slice(open, i + 1);
}

/** STEP_TYPES object literal parsed straight out of the editor source. */
function uiStepTypesFromSource() {
    const start = EDITOR_SRC.indexOf('const STEP_TYPES = {');
    expect(start).toBeGreaterThan(-1);
    return new Function(`return (${blockAt(EDITOR_SRC, start)});`)();
}

/** Body of a `function name(` / `async function name(` in `source` (default: the settings page). */
function uiFunctionBody(name, source = VIEW) {
    const start = source.search(new RegExp(`(async )?function ${name}\\(`));
    expect(start).toBeGreaterThan(-1);
    return blockAt(source, start);
}

const UI_KIND = { range: 'number', number: 'number', checkbox: 'boolean', select: 'select', color: 'color' };
const STEP_NAMES = Object.keys(BUILTIN_STEP_SCHEMAS);

// Inputs the browser can actually produce for an emptied or mistyped control, plus the
// string/legacy forms an older saved row may hold.
const BAD_NUMBERS = [null, undefined, '', 'abc', NaN, Infinity, {}, [], true];

describe('built-in step parameters', () => {
    it('covers exactly the six built-in steps the UI offers', () => {
        expect(STEP_NAMES.sort()).toEqual(Object.keys(uiStepTypes()).sort());
        expect(STEP_NAMES.sort()).toEqual(
            ['crop', 'illumination_normalization', 'noise', 'pad', 'resize', 'rotate'],
        );
    });

    describe.each(STEP_NAMES)('%s', (type) => {
        const schema = BUILTIN_STEP_SCHEMAS[type];
        const uiFields = uiStepTypes()[type].fields;

        it('matches the UI field schema (names, kinds, ranges, defaults, options)', () => {
            expect(uiFields.map((f) => f.key).sort()).toEqual(Object.keys(schema).sort());
            for (const f of uiFields) {
                const s = schema[f.key];
                expect([f.key, s.kind]).toEqual([f.key, UI_KIND[f.type]]);
                expect([f.key, s.default]).toEqual([f.key, f.default]);
                if (f.min !== undefined) expect([f.key, s.min, s.max]).toEqual([f.key, f.min, f.max]);
                if (f.options) expect([f.key, s.options]).toEqual([f.key, f.options]);
            }
        });

        it('only uses parameter names the Python runner reads', () => {
            for (const key of Object.keys(schema)) {
                expect([key, RUNNER.includes(`"${key}"`)]).toEqual([key, true]);
            }
        });

        it('passes the UI default payload through unchanged', () => {
            const uiDefaults = Object.fromEntries(uiFields.map((f) => [f.key, f.default]));
            expect(normalizeStepParams(type, uiDefaults)).toEqual(uiDefaults);
            expect(defaultStepParams(type)).toEqual(uiDefaults);
        });

        it('turns empty/invalid inputs into the default instead of null', () => {
            for (const [key, field] of Object.entries(schema)) {
                const bad = field.kind === 'number' ? BAD_NUMBERS : [null, undefined, 'nope', 42];
                for (const value of bad) {
                    const out = normalizeStepParams(type, { [key]: value });
                    expect([key, value, out[key]]).toEqual([key, value, field.default]);
                }
            }
            // JSON round trip of NaN is exactly what the browser used to send.
            const fromBrowser = JSON.parse(JSON.stringify(
                Object.fromEntries(Object.keys(schema).map((k) => [k, NaN])),
            ));
            const out = normalizeStepParams(type, fromBrowser);
            for (const value of Object.values(out)) expect(value).not.toBeNull();
        });

        it('coerces numeric strings, clamps to range and rounds integer fields', () => {
            for (const [key, field] of Object.entries(schema)) {
                if (field.kind !== 'number') continue;
                const mid = (field.min + field.max) / 2;
                const expectedMid = field.integer ? Math.round(mid) : mid;
                expect(normalizeStepParams(type, { [key]: String(mid) })[key]).toBe(expectedMid);
                expect(normalizeStepParams(type, { [key]: field.max + 1000 })[key]).toBe(field.max);
                expect(normalizeStepParams(type, { [key]: field.min - 1000 })[key]).toBe(field.min);
                if (field.integer) {
                    expect(normalizeStepParams(type, { [key]: field.min + 0.6 })[key]).toBe(field.min + 1);
                }
            }
        });

        it('drops unknown keys', () => {
            expect(normalizeStepParams(type, { bogus: 1 })).not.toHaveProperty('bogus');
        });
    });

    it('accepts booleans in string form and normalizes colors', () => {
        expect(normalizeStepParams('resize', { keepAspectRatio: 'false' }).keepAspectRatio).toBe(false);
        expect(normalizeStepParams('rotate', { expand: 'true' }).expand).toBe(true);
        expect(normalizeStepParams('pad', { color: '#FF0000' }).color).toBe('#ff0000');
        // Legacy [b, g, r] triple -> "#rrggbb".
        expect(normalizeStepParams('pad', { color: [255, 0, 16] }).color).toBe('#1000ff');
        expect(normalizeStepParams('pad', { color: 'red' }).color).toBe('#000000');
    });

    it('leaves custom step params alone', () => {
        expect(normalizeStepParams('custom', { anything: 'goes' })).toEqual({ anything: 'goes' });
    });
});

describe('settings page wiring', () => {
    it('the editor module exposes the same STEP_TYPES its source declares', () => {
        expect(uiStepTypesFromSource()).toEqual(uiStepTypes());
    });

    it('"Apply to All Images" sends the selected pipeline id', () => {
        expect(uiFunctionBody('applyToAll')).toMatch(/pipelineId:\s*selected\.id/);
    });

    it('"Apply to All Images" saves the pipeline before starting the job', () => {
        const body = uiFunctionBody('applyToAll');
        const save = body.indexOf('editor.save(');
        const apply = body.indexOf('/apply');
        expect(save).toBeGreaterThan(-1);
        expect(apply).toBeGreaterThan(save);
        expect(body.slice(save - 10, save)).toMatch(/await\s*$/);
    });

    it('never stores NaN from an emptied number box', () => {
        const render = uiFunctionBody('renderPipeline', EDITOR_SRC);
        expect(render).toMatch(/Number\.isNaN\(value\)\) return;/);
    });
});
