const queries = require("../../queries/queries");
const express = require("express");
const fs = require("fs");
const path = require("path");
const { IMAGE_PAGE, pageFromRequest, pageBody } = require("../../utils/pagination");

async function getImagesForRun(runPath) {
    const imageExtensions = new Set([
        ".jpg", ".jpeg", ".png", ".gif",
        ".webp", ".bmp", ".tiff", ".tif",
        ".svg", ".avif"
    ]);

    const results = [];

    // withFileTypes + async: no per-file stat and no event-loop stall on big runs.
    async function collect(dir) {
        let entries;
        try {
            entries = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch (err) {
            return; // folder missing
        }

        for (const entry of entries) {
            if (!entry.isFile()) {
                continue;
            }
            if (!imageExtensions.has(path.extname(entry.name).toLowerCase())) {
                continue;
            }
            results.push(path.relative(runPath, path.join(dir, entry.name)).replace(/\\/g, "/"));
        }
    }

    // older output formats still have images in the root directory
    // but new runs have their images moved into the `images/` directory.
    // such, we collect both
    await collect(runPath);
    await collect(path.join(runPath, "images"));

    return results;
}

/**
 * @param {Request} req the request
 * @param {Response} res the response
*/
async function getRunImages(req, res) {
    try {
        const { Admin, PName } = req.query;
        const runId = req.params.runId;

        if (!Admin || !PName || !runId) {
            return res.status(400).json({ error: "Missing parameters" });
        }

        const safeRegex = /^[a-zA-Z0-9._-]+$/; // prevent path escapes

        if (
            !safeRegex.test(Admin) ||
            !safeRegex.test(PName) ||
            !safeRegex.test(runId)
        ) {
            return res.status(400).json({ error: "Invalid identifier" });
        }

        const baseProjectsPath = path.join(process.cwd(), "public", "projects");

        const projectPath = path.join(
            baseProjectsPath,
            `${Admin}-${PName}`
        );

        const runPath = path.join(
            projectPath,
            "inference",
            "logs",
            runId
        );

        // ensure path does not escape logs folder
        const normalizedRunPath = path.normalize(runPath);

        const normalizedBase = path.normalize(
            path.join(projectPath, "inference", "logs")
        );

        if (!normalizedRunPath.startsWith(normalizedBase)) {
            return res.status(400).json({ error: "Invalid path" });
        }

        if (!fs.existsSync(normalizedRunPath)) {
            return res.status(404).json({ error: "Run not found" });
        }

        // Paged (default 100, max 500) so a run with thousands of outputs never sends
        // its whole folder at once; `images` keeps its shape for older callers.
        const page = pageFromRequest(req, res, IMAGE_PAGE);
        if (!page) return;

        const images = (await getImagesForRun(runPath)).sort();

        return res.status(200).send(pageBody("images", images, page));
    } catch (error) {
        global.logger.error(error);
        return res.status(500).send("Error fetching run images");
    }
}

module.exports = getRunImages;
