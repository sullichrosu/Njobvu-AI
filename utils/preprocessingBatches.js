const fs = require("fs");
const path = require("path");

const JOB_ID_PATTERN = /^\d+$/;
const TRANSFORMS_FILE = "transforms.json";
const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".bmp", ".webp", ".tif", ".tiff"]);
// A box that keeps less than this share of its area inside the processed image is dropped.
const MIN_VISIBLE_FRACTION = 0.2;
const MAX_BATCH_NAME_LENGTH = 100;

function batchesRoot(projectPath) {
    return path.join(projectPath, "preprocessing", "output");
}

function batchDir(projectPath, jobId) {
    if (!JOB_ID_PATTERN.test(String(jobId))) {
        return null;
    }
    return path.join(batchesRoot(projectPath), String(jobId));
}

function readJson(filePath) {
    try {
        return JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch (err) {
        return null;
    }
}

/** Completed /apply jobs whose output folder still exists, newest first. */
function listBatches(projectPath) {
    const jobsDir = path.join(projectPath, "preprocessing", "jobs");
    let entries;
    try {
        entries = fs.readdirSync(jobsDir);
    } catch (err) {
        return [];
    }

    const batches = [];
    for (const entry of entries) {
        const match = /^(\d+)-status\.json$/.exec(entry);
        if (!match) continue;

        const jobId = match[1];
        const status = readJson(path.join(jobsDir, entry));
        const dir = batchDir(projectPath, jobId);
        if (!status || status.state !== "completed" || !dir || !fs.existsSync(dir)) continue;

        const manifest = readJson(path.join(jobsDir, `${jobId}-manifest.json`)) || {};
        const meta = readJson(metaPath(projectPath, jobId)) || {};
        batches.push({
            jobId,
            name: meta.name || "",
            // Which saved pipeline made this batch (null for batches from before named pipelines).
            pipelineId: meta.pipelineId || null,
            pipelineName: meta.pipelineName || null,
            startedAt: status.startedAt || null,
            finishedAt: status.finishedAt || null,
            processed: status.processed || 0,
            skipped: status.skipped || 0,
            steps: (manifest.steps || []).map((step) => step.scriptName || step.type),
            // Batches made before label remapping existed have no transforms file.
            hasTransforms: fs.existsSync(path.join(dir, TRANSFORMS_FILE)),
        });
    }

    return batches.sort((a, b) => Number(b.jobId) - Number(a.jobId));
}

/** Image files directly inside `dir`: no label .txt files, macOS "._" files or sub-folders. */
function listImageFiles(dir) {
    return fs
        .readdirSync(dir, { withFileTypes: true })
        .filter(
            (e) =>
                e.isFile() &&
                !e.name.startsWith(".") &&
                IMAGE_EXTENSIONS.has(path.extname(e.name).toLowerCase()),
        )
        .map((e) => e.name)
        .sort();
}

/**
 * Async listImageFiles for request handlers: a folder of 100k images is read without
 * blocking the event loop. Sorted, so limit/offset pages are stable between requests.
 * Resolves to null when the folder does not exist.
 */
async function listImageFilesAsync(dir) {
    let entries;
    try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (err) {
        if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
        throw err;
    }
    return entries
        .filter(
            (e) =>
                e.isFile() &&
                !e.name.startsWith(".") &&
                IMAGE_EXTENSIONS.has(path.extname(e.name).toLowerCase()),
        )
        .map((e) => e.name)
        .sort();
}

function metaPath(projectPath, jobId) {
    return path.join(projectPath, "preprocessing", "jobs", `${jobId}-meta.json`);
}

/** Cleans a user-typed batch name: trimmed, control characters removed, 100 characters at most. */
function normalizeBatchName(raw) {
    if (raw === undefined || raw === null) return { value: "" };
    if (typeof raw !== "string") return { error: "name must be a string" };
    const value = raw.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
    if (value.length > MAX_BATCH_NAME_LENGTH) {
        return { error: `name is too long (max ${MAX_BATCH_NAME_LENGTH} characters)` };
    }
    return { value };
}

/** Merges `fields` into a job's meta file (name, and for post-processing jobs kind/runId). */
function writeJobMeta(projectPath, jobId, fields) {
    const file = metaPath(projectPath, jobId);
    const meta = { ...(readJson(file) || {}), ...fields };
    fs.writeFileSync(file, JSON.stringify(meta));
}

function writeBatchName(projectPath, jobId, name) {
    const file = metaPath(projectPath, jobId);
    const meta = readJson(file) || {};
    if (name) {
        meta.name = name;
    } else {
        delete meta.name;
    }
    fs.writeFileSync(file, JSON.stringify(meta));
}

function listBatchImages(projectPath, jobId) {
    const dir = batchDir(projectPath, jobId);
    if (!dir) return null;
    try {
        return listImageFiles(dir);
    } catch (err) {
        return null;
    }
}

/** { dir, transforms } for a batch, or null when it does not exist or predates transforms. */
function loadBatch(projectPath, jobId) {
    const dir = batchDir(projectPath, jobId);
    if (!dir) return null;
    const transforms = readJson(path.join(dir, TRANSFORMS_FILE));
    if (!transforms) return null;
    const meta = readJson(metaPath(projectPath, jobId)) || {};
    return { dir, transforms, pipelineId: meta.pipelineId || null, pipelineName: meta.pipelineName || null };
}

function applyMatrix(m, x, y) {
    return { x: m[0] * x + m[1] * y + m[2], y: m[3] * x + m[4] * y + m[5] };
}

function parseCoordinateList(value) {
    const items = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
    return items.map((v) => Number(typeof v === "string" ? v.trim() : v)).filter(Number.isFinite);
}

function boundsOf(points) {
    const xs = points.map((p) => p.x);
    const ys = points.map((p) => p.y);
    return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
}

function clampPoint(p, width, height) {
    return { x: Math.min(width, Math.max(0, p.x)), y: Math.min(height, Math.max(0, p.y)) };
}

/**
 * Maps one label row (DB shape: X/Y/W/H top-left rectangle, or X/Y as comma-separated
 * polygon coordinates) into a processed image's pixel space. Returns the new row, or
 * null if less than MIN_VISIBLE_FRACTION of the box is still inside the image.
 *
 * Rectangles come back as the bounding rectangle of the transformed corners, so a
 * rotation by a non-multiple of 90 degrees makes the box looser, not wrong.
 */
function transformLabelRow(row, transform) {
    const { matrix, width, height } = transform;

    const xs = parseCoordinateList(row.X);
    const ys = parseCoordinateList(row.Y);
    const isPolygon = xs.length >= 3 && xs.length === ys.length;

    let points;
    if (isPolygon) {
        points = xs.map((x, i) => ({ x, y: ys[i] }));
    } else {
        const left = Number(row.X);
        const top = Number(row.Y);
        const w = Number(row.W);
        const h = Number(row.H);
        if (![left, top, w, h].every(Number.isFinite) || w < 0 || h < 0) return null;
        points = [
            { x: left, y: top },
            { x: left + w, y: top },
            { x: left + w, y: top + h },
            { x: left, y: top + h },
        ];
    }

    const mapped = points.map((p) => applyMatrix(matrix, p.x, p.y));
    const free = boundsOf(mapped);
    const freeArea = (free.maxX - free.minX) * (free.maxY - free.minY);

    const clamped = mapped.map((p) => clampPoint(p, width, height));
    const kept = boundsOf(clamped);
    const keptArea = (kept.maxX - kept.minX) * (kept.maxY - kept.minY);

    if (kept.maxX - kept.minX <= 0 || kept.maxY - kept.minY <= 0) return null;
    if (freeArea > 0 && keptArea / freeArea < MIN_VISIBLE_FRACTION) return null;

    if (isPolygon) {
        return {
            ...row,
            X: clamped.map((p) => p.x).join(","),
            Y: clamped.map((p) => p.y).join(","),
        };
    }

    return {
        ...row,
        X: kept.minX,
        Y: kept.minY,
        W: kept.maxX - kept.minX,
        H: kept.maxY - kept.minY,
    };
}

// Inference run folder names come from timestamps; anything outside this set (or a
// bare "."/"..") is refused before it reaches path.join.
const RUN_ID_PATTERN = /^[a-zA-Z0-9._-]+$/;
const POSTPROCESS_DIR_NAME = "postprocessing";

/**
 * Resolves inference/logs/<runId> for a project.
 * Returns { runId, dir, finished } or { status, error }.
 * `finished` is true when the run wrote done.log (the inference page's DONE state).
 */
function resolveInferenceRun(projectPath, runId) {
    if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId) || /^\.+$/.test(runId)) {
        return { status: 400, error: "Invalid inference run id" };
    }
    const logsDir = path.join(projectPath, "inference", "logs");
    const dir = path.join(logsDir, runId);
    if (path.dirname(dir) !== logsDir) {
        return { status: 400, error: "Invalid inference run id" };
    }
    let stat;
    try {
        stat = fs.statSync(dir);
    } catch (err) {
        return { status: 404, error: "Inference run not found" };
    }
    if (!stat.isDirectory()) {
        return { status: 404, error: "Inference run not found" };
    }
    return { runId, dir, finished: fs.existsSync(path.join(dir, "done.log")) };
}

/**
 * Directory holding a run's output images: newer runs keep them in images/, older
 * ones in the run root (same two places routes/inference/getRunImages.js reads).
 * Returns null when neither has any image.
 */
function inferenceRunImagesDir(runDir) {
    for (const dir of [path.join(runDir, "images"), runDir]) {
        try {
            if (listImageFiles(dir).length > 0) return dir;
        } catch (err) {
            // missing folder - try the next one
        }
    }
    return null;
}

function postprocessDir(runDir, jobId) {
    if (!JOB_ID_PATTERN.test(String(jobId))) {
        return null;
    }
    return path.join(runDir, POSTPROCESS_DIR_NAME, String(jobId));
}

/** Post-processing jobs started for one inference run, newest first, any state. */
function listPostprocessJobs(projectPath, run) {
    const jobsDir = path.join(projectPath, "preprocessing", "jobs");
    let entries;
    try {
        entries = fs.readdirSync(jobsDir);
    } catch (err) {
        return [];
    }

    const jobs = [];
    for (const entry of entries) {
        const match = /^(\d+)-meta\.json$/.exec(entry);
        if (!match) continue;
        const meta = readJson(path.join(jobsDir, entry));
        if (!meta || meta.kind !== "postprocessing" || meta.runId !== run.runId) continue;

        const jobId = match[1];
        const status = readJson(path.join(jobsDir, `${jobId}-status.json`)) || {};
        const manifest = readJson(path.join(jobsDir, `${jobId}-manifest.json`)) || {};
        const outputDir = postprocessDir(run.dir, jobId);
        // A completed job whose output was removed (e.g. run re-created) is not listed.
        if (status.state === "completed" && !fs.existsSync(outputDir)) continue;

        jobs.push({
            jobId,
            name: meta.name || "",
            pipelineId: meta.pipelineId || null,
            pipelineName: meta.pipelineName || null,
            state: status.state || "unknown",
            total: status.total || 0,
            processed: status.processed || 0,
            skipped: status.skipped || 0,
            error: status.error,
            startedAt: status.startedAt || null,
            finishedAt: status.finishedAt || null,
            steps: (manifest.steps || []).map((step) => step.scriptName || step.type),
        });
    }

    return jobs.sort((a, b) => Number(b.jobId) - Number(a.jobId));
}

module.exports = {
    listImageFilesAsync,
    POSTPROCESS_DIR_NAME,
    resolveInferenceRun,
    inferenceRunImagesDir,
    postprocessDir,
    listPostprocessJobs,
    writeJobMeta,
    IMAGE_EXTENSIONS,
    JOB_ID_PATTERN,
    TRANSFORMS_FILE,
    batchDir,
    listBatches,
    listImageFiles,
    listBatchImages,
    normalizeBatchName,
    writeBatchName,
    loadBatch,
    transformLabelRow,
};
