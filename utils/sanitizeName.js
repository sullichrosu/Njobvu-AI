const path = require("path");

/**
 * Trims whitespace and replaces spaces and special characters with underscores
 * while preserving alphanumeric characters, hyphens, and underscores.
 */
function sanitizeProjectName(name) {
    if (typeof name !== "string") {
        return "";
    }

    return name
        .trim()
        .replace(/^[^a-zA-Z0-9_-]+|[^a-zA-Z0-9_-]+$/g, "")
        .replace(/[^a-zA-Z0-9_-]+/g, "_");
}

/**
 * Sanitizes a filename by trimming whitespace and replacing spaces and special
 * characters in the stem with underscores while preserving the file extension.
 */
function sanitizeFileName(fileName) {
    if (typeof fileName !== "string") {
        return "";
    }

    const trimmed = fileName.trim();
    if (!trimmed) {
        return "";
    }

    const ext = path.extname(trimmed);
    const stem = ext ? trimmed.slice(0, trimmed.length - ext.length) : trimmed;

    const cleanStem = stem
        .trim()
        .replace(/^[^a-zA-Z0-9_-]+|[^a-zA-Z0-9_-]+$/g, "")
        .replace(/[^a-zA-Z0-9_-]+/g, "_");

    const cleanExt = ext.replace(/[^a-zA-Z0-9.]/g, "");

    return `${cleanStem || "file"}${cleanExt}`;
}

module.exports = {
    sanitizeProjectName,
    sanitizeFileName,
};
