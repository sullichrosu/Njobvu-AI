const crypto = require("crypto");
const getDbClient = require("../getDbClient");

const DEFAULT_PIPELINE_NAME = "Default";

function rowsOf(result) {
    if (Array.isArray(result)) return result;
    return (result && result.rows) || [];
}

/**
 * Named pipelines (PreprocessingPipelines) own their steps through
 * PreprocessingSteps.PipelineId. Projects created before named pipelines existed have
 * steps with no PipelineId: those are moved into a "Default" pre-processing pipeline so
 * nothing the user built is lost. Idempotent; safe to run on every start.
 */
async function ensurePipelineSchema(projectPath) {
    const db = getDbClient(projectPath);
    // Normally created by migrateProjectDb; repeated here so this also works on its own.
    await db.run(
        "CREATE TABLE IF NOT EXISTS PreprocessingScripts (ScriptId VARCHAR NOT NULL PRIMARY KEY, Name VARCHAR NOT NULL, FileName VARCHAR NOT NULL, UploadedAt TEXT NOT NULL, PythonPath TEXT DEFAULT NULL)",
    );
    await db.run(
        "CREATE TABLE IF NOT EXISTS PreprocessingSteps (StepId VARCHAR NOT NULL PRIMARY KEY, StepType VARCHAR NOT NULL, ScriptId VARCHAR, Enabled INTEGER NOT NULL DEFAULT 1, StepOrder INTEGER NOT NULL, Params TEXT NOT NULL DEFAULT '{}', PipelineId VARCHAR DEFAULT NULL, FOREIGN KEY(ScriptId) REFERENCES PreprocessingScripts(ScriptId))",
    );
    await db.run(
        "CREATE TABLE IF NOT EXISTS PreprocessingPipelines (PipelineId VARCHAR NOT NULL PRIMARY KEY, Name VARCHAR NOT NULL, Kind VARCHAR NOT NULL DEFAULT 'pre', CreatedAt TEXT NOT NULL, UpdatedAt TEXT NOT NULL)",
    );

    const columns = rowsOf(await db.all("PRAGMA table_info(PreprocessingSteps)"));
    if (columns.length > 0 && !columns.some((column) => column.name === "PipelineId")) {
        await db.run("ALTER TABLE PreprocessingSteps ADD COLUMN PipelineId VARCHAR DEFAULT NULL");
    }

    const orphan = rowsOf(await db.all("SELECT COUNT(*) AS count FROM PreprocessingSteps WHERE PipelineId IS NULL"))[0];
    const orphanCount = Number(orphan && orphan.count) || 0;
    if (orphanCount > 0) {
        const now = new Date().toISOString();
        const pipelineId = crypto.randomUUID();
        await db.run(
            "INSERT INTO PreprocessingPipelines (PipelineId, Name, Kind, CreatedAt, UpdatedAt) VALUES (?, ?, 'pre', ?, ?)",
            [pipelineId, await uniqueName(db, DEFAULT_PIPELINE_NAME, "pre"), now, now],
        );
        await db.run("UPDATE PreprocessingSteps SET PipelineId = ? WHERE PipelineId IS NULL", [pipelineId]);
        return { migratedPipelineId: pipelineId, migratedSteps: orphanCount };
    }
    return { migratedPipelineId: null, migratedSteps: 0 };
}

// "Default", then "Default (2)", ... so the migration never collides with a user's name.
async function uniqueName(db, base, kind) {
    const taken = new Set(
        rowsOf(await db.all("SELECT Name FROM PreprocessingPipelines WHERE Kind = ?", [kind]))
            .map((row) => String(row.Name).toLowerCase()),
    );
    if (!taken.has(base.toLowerCase())) return base;
    for (let i = 2; ; i++) {
        const candidate = `${base} (${i})`;
        if (!taken.has(candidate.toLowerCase())) return candidate;
    }
}

module.exports = {
    managed: {},
    DEFAULT_PIPELINE_NAME,
    project: {
        ensurePipelineSchema,

        listPipelines: async function (projectPath, kind) {
            const db = getDbClient(projectPath);
            const where = kind ? "WHERE p.Kind = ?" : "";
            const query =
                "SELECT p.PipelineId, p.Name, p.Kind, p.CreatedAt, p.UpdatedAt, " +
                "COUNT(s.StepId) AS StepCount, COALESCE(SUM(s.Enabled), 0) AS EnabledStepCount " +
                "FROM PreprocessingPipelines p LEFT JOIN PreprocessingSteps s ON s.PipelineId = p.PipelineId " +
                `${where} GROUP BY p.PipelineId ORDER BY p.CreatedAt ASC, p.Name ASC`;
            return db.all(query, kind ? [kind] : []);
        },
        getPipelineById: async function (projectPath, pipelineId) {
            const db = getDbClient(projectPath);
            return db.get(
                "SELECT PipelineId, Name, Kind, CreatedAt, UpdatedAt FROM PreprocessingPipelines WHERE PipelineId = ?",
                [pipelineId],
            );
        },
        findPipelineByName: async function (projectPath, kind, name) {
            const db = getDbClient(projectPath);
            return db.get(
                "SELECT PipelineId, Name, Kind FROM PreprocessingPipelines WHERE Kind = ? AND lower(Name) = lower(?)",
                [kind, name],
            );
        },
        createPipeline: async function (projectPath, pipeline) {
            const db = getDbClient(projectPath);
            await db.run(
                "INSERT INTO PreprocessingPipelines (PipelineId, Name, Kind, CreatedAt, UpdatedAt) VALUES (?, ?, ?, ?, ?)",
                [pipeline.id, pipeline.name, pipeline.kind, pipeline.createdAt, pipeline.createdAt],
            );
            return { success: true };
        },
        renamePipeline: async function (projectPath, pipelineId, name) {
            const db = getDbClient(projectPath);
            return db.run(
                "UPDATE PreprocessingPipelines SET Name = ?, UpdatedAt = ? WHERE PipelineId = ?",
                [name, new Date().toISOString(), pipelineId],
            );
        },
        deletePipeline: async function (projectPath, pipelineId) {
            const db = getDbClient(projectPath);
            await db.run("DELETE FROM PreprocessingSteps WHERE PipelineId = ?", [pipelineId]);
            return db.run("DELETE FROM PreprocessingPipelines WHERE PipelineId = ?", [pipelineId]);
        },
        getPipeline: async function (projectPath, pipelineId) {
            const db = getDbClient(projectPath);
            const query =
                "SELECT StepId, StepType, ScriptId, Enabled, StepOrder, Params FROM PreprocessingSteps WHERE PipelineId = ? ORDER BY StepOrder ASC";
            return db.all(query, [pipelineId]);
        },
        // Step ids owned by other pipelines, so a client can't reuse (and collide on) them.
        getForeignStepIds: async function (projectPath, pipelineId) {
            const db = getDbClient(projectPath);
            return db.all("SELECT StepId FROM PreprocessingSteps WHERE PipelineId IS NOT ?", [pipelineId]);
        },
        replacePipeline: async function (projectPath, pipelineId, steps) {
            const db = getDbClient(projectPath);
            await db.run("DELETE FROM PreprocessingSteps WHERE PipelineId = ?", [pipelineId]);

            for (const step of steps) {
                await db.run(
                    "INSERT INTO PreprocessingSteps (StepId, StepType, ScriptId, Enabled, StepOrder, Params, PipelineId) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    [
                        step.id,
                        step.type,
                        step.scriptId || null,
                        step.enabled ? 1 : 0,
                        step.order,
                        JSON.stringify(step.params || {}),
                        pipelineId,
                    ],
                );
            }
            await db.run(
                "UPDATE PreprocessingPipelines SET UpdatedAt = ? WHERE PipelineId = ?",
                [new Date().toISOString(), pipelineId],
            );

            return { success: true };
        },
        getCustomScripts: async function (projectPath) {
            const db = getDbClient(projectPath);
            const query =
                "SELECT ScriptId, Name, FileName, UploadedAt, PythonPath FROM PreprocessingScripts ORDER BY UploadedAt ASC";
            const result = await db.all(query);

            return result;
        },
        getCustomScriptById: async function (projectPath, scriptId) {
            const db = getDbClient(projectPath);
            const query =
                "SELECT ScriptId, Name, FileName, UploadedAt, PythonPath FROM PreprocessingScripts WHERE ScriptId = ?";
            const result = await db.get(query, [scriptId]);

            return result;
        },
        addCustomScript: async function (projectPath, script) {
            const db = getDbClient(projectPath);
            const query =
                "INSERT INTO PreprocessingScripts (ScriptId, Name, FileName, UploadedAt) VALUES (?, ?, ?, ?)";
            await db.run(query, [script.id, script.name, script.fileName, script.uploadedAt]);

            return { success: true };
        },
        setCustomScriptPythonPath: async function (projectPath, scriptId, pythonPath) {
            const db = getDbClient(projectPath);
            const query = "UPDATE PreprocessingScripts SET PythonPath = ? WHERE ScriptId = ?";
            const result = await db.run(query, [pythonPath || null, scriptId]);

            return result;
        },
        deleteCustomScript: async function (projectPath, scriptId) {
            const db = getDbClient(projectPath);
            const query = "DELETE FROM PreprocessingScripts WHERE ScriptId = ?";
            const result = await db.run(query, [scriptId]);

            return result;
        },
    },
};
