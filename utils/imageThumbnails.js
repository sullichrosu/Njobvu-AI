/**
 * On-the-fly thumbnails for the pre/post-processing image viewers.
 *
 * `GET .../images/:name?thumb=<px>` returns a WebP no larger than <px> on its longest side,
 * so a page of grid cards costs a few KB each instead of the full-resolution originals.
 * libvips (sharp) reads and decodes the source straight from disk (JPEGs with
 * shrink-on-load), so the original is never loaded into the Node heap; only the
 * few-KB WebP result is buffered before it is sent.
 * Nothing is written to disk: thumbnails never show up in a batch, a run download or a
 * training set.
 */
const fs = require("fs");

let sharp = null;
try {
    sharp = require("sharp");
} catch (err) {
    sharp = null; // optional native dependency; fall back to the full image
}

const MIN_THUMB = 32;
const MAX_THUMB = 512;
const DEFAULT_THUMB = 256;
// Refuse to decode absurd inputs (decompression bombs) - ~100 megapixels.
const MAX_INPUT_PIXELS = 100 * 1000 * 1000;

/**
 * `thumb` query value -> pixel size, or null when no thumbnail was asked for.
 * "1"/"true"/"" mean the default size; numbers are clamped to [32, 512].
 * Returns { error } for anything else.
 */
function parseThumbSize(raw) {
    if (raw === undefined) return { value: null };
    if (typeof raw !== "string") return { error: "thumb must be a size in pixels" };
    const value = raw.trim().toLowerCase();
    if (value === "" || value === "1" || value === "true") return { value: DEFAULT_THUMB };
    if (!/^\d+$/.test(value)) return { error: "thumb must be a size in pixels" };
    return { value: Math.min(MAX_THUMB, Math.max(MIN_THUMB, Number(value))) };
}

/**
 * Sends `filePath` as the full image, or as a thumbnail when `req.query.thumb` is set.
 * The caller has already validated the path and that the file exists.
 */
function sendImage(req, res, filePath) {
    const size = parseThumbSize(req.query && req.query.thumb);
    if (size.error) {
        return res.status(400).json({ success: false, error: size.error });
    }
    if (size.value === null || !sharp) {
        return res.sendFile(filePath);
    }

    let stat;
    try {
        stat = fs.statSync(filePath);
    } catch (err) {
        return res.status(404).json({ success: false, error: "Image not found" });
    }

    // Cheap revalidation: the thumbnail only changes if the file (or requested size) does.
    const etag = `W/"t${size.value}-${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
    res.set("ETag", etag);
    res.set("Cache-Control", "private, max-age=3600");
    if (req.headers["if-none-match"] === etag) {
        return res.status(304).end();
    }

    return sharp(filePath, { limitInputPixels: MAX_INPUT_PIXELS, failOn: "error" })
        .rotate() // honour EXIF orientation like the browser does for the full image
        .resize(size.value, size.value, { fit: "inside", withoutEnlargement: true })
        .webp({ quality: 70 })
        .toBuffer()
        .then((buffer) => {
            res.type("image/webp");
            res.send(buffer);
        })
        .catch((err) => {
            if (global.logger) global.logger.error(`Thumbnail failed for ${filePath}: ${err.message}`);
            res.removeHeader("ETag");
            res.removeHeader("Cache-Control");
            res.status(422).json({ success: false, error: "Could not make a thumbnail of this image" });
        });
}

module.exports = { parseThumbSize, sendImage, DEFAULT_THUMB, MAX_THUMB, MIN_THUMB };
