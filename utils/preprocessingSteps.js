/**
 * Parameter schema for the built-in pre-processing steps, and the normalizer that turns
 * whatever the browser (or an older saved row) sent into the exact types
 * controllers/preprocessing/run_pipeline.py expects.
 *
 * It mirrors STEP_TYPES in views/settings/preprocessingSettings.ejs (keys, ranges, defaults,
 * options); tests/unit/preprocessingSteps.test.js fails if the two drift apart.
 *
 * Why this exists: an emptied or half-typed <input type="number"> becomes NaN in the page,
 * which JSON.stringify turns into null, and `int(None)` in the runner then failed the whole
 * job. Normalizing on save and again when the manifest is built means the runner only ever
 * sees finite, in-range numbers, real booleans, known select options and "#rrggbb" colors.
 */

const BUILTIN_STEP_SCHEMAS = {
    illumination_normalization: {
        method: { kind: "select", options: ["clahe", "histogram_equalization"], default: "clahe" },
        clipLimit: { kind: "number", min: 1, max: 10, default: 2.0 },
        tileGridSize: { kind: "number", min: 2, max: 16, integer: true, default: 8 },
    },
    resize: {
        width: { kind: "number", min: 1, max: 8192, integer: true, default: 640 },
        height: { kind: "number", min: 1, max: 8192, integer: true, default: 640 },
        keepAspectRatio: { kind: "boolean", default: true },
        interpolation: { kind: "select", options: ["linear", "nearest", "cubic"], default: "linear" },
    },
    rotate: {
        angle: { kind: "number", min: -180, max: 180, default: 0 },
        expand: { kind: "boolean", default: false },
    },
    crop: {
        top: { kind: "number", min: 0, max: 45, default: 0 },
        bottom: { kind: "number", min: 0, max: 45, default: 0 },
        left: { kind: "number", min: 0, max: 45, default: 0 },
        right: { kind: "number", min: 0, max: 45, default: 0 },
    },
    pad: {
        top: { kind: "number", min: 0, max: 2048, integer: true, default: 0 },
        bottom: { kind: "number", min: 0, max: 2048, integer: true, default: 0 },
        left: { kind: "number", min: 0, max: 2048, integer: true, default: 0 },
        right: { kind: "number", min: 0, max: 2048, integer: true, default: 0 },
        mode: { kind: "select", options: ["constant", "reflect", "replicate"], default: "constant" },
        color: { kind: "color", default: "#000000" },
    },
    noise: {
        type: { kind: "select", options: ["gaussian", "salt_pepper"], default: "gaussian" },
        amount: { kind: "number", min: 0, max: 1, default: 0.05 },
    },
};

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

function toNumber(value) {
    if (typeof value === "number") return value;
    if (typeof value === "string" && value.trim() !== "") return Number(value);
    return NaN;
}

function normalizeField(field, value) {
    switch (field.kind) {
        case "number": {
            let n = toNumber(value);
            if (!Number.isFinite(n)) return field.default;
            n = Math.min(field.max, Math.max(field.min, n));
            return field.integer ? Math.round(n) : n;
        }
        case "boolean":
            if (typeof value === "boolean") return value;
            if (value === "true" || value === 1 || value === "1") return true;
            if (value === "false" || value === 0 || value === "0") return false;
            return field.default;
        case "select":
            return field.options.includes(value) ? value : field.default;
        case "color":
            if (typeof value === "string" && HEX_COLOR.test(value)) return value.toLowerCase();
            // Older saved rows may hold a [b, g, r] triple; keep it if it is valid.
            if (Array.isArray(value) && value.length === 3 && value.every((c) => Number.isInteger(c) && c >= 0 && c <= 255)) {
                const [b, g, r] = value;
                return "#" + [r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("");
            }
            return field.default;
        default:
            return field.default;
    }
}

/**
 * Typed, clamped, default-filled params for a built-in step. Unknown keys are dropped.
 * Custom (and unknown) step types are returned unchanged.
 */
function normalizeStepParams(type, params) {
    const schema = BUILTIN_STEP_SCHEMAS[type];
    if (!schema) return params || {};
    const source = params && typeof params === "object" ? params : {};
    const out = {};
    for (const [key, field] of Object.entries(schema)) {
        out[key] = normalizeField(field, source[key]);
    }
    return out;
}

function defaultStepParams(type) {
    return normalizeStepParams(type, {});
}

module.exports = { BUILTIN_STEP_SCHEMAS, normalizeStepParams, defaultStepParams };
