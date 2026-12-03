const fs = require("fs");
const path = require("path");
const queries = require("../../../queries/queries");
const { hasSlurmAccess, isSlurmConfigured, getSlurmPartitions, getPartitionsForUser } = require("../../../utils/slurmAccess");
const { submitSbatchJob, getSlurmJobRuntimeStatus } = require("../../../utils/slurmSubmit");
const slurmStaging = require("../../../utils/slurmStaging");
const { prepareTrainingSubmission } = require("../../../utils/slurmTrainingJob");
const { prepareYoloTrainingSubmission } = require("../../../utils/slurmYoloTrainingJob");
const { prepareInferenceSubmission } = require("../../../utils/slurmInferenceJob");

const TERMINAL_STATUSES = new Set(["COMPLETED", "FAILED", "CANCELLED", "TIMEOUT", "NODE_FAIL", "OUT_OF_MEMORY"]);

// GET /api/v2/slurm/access - lets the front end decide whether to offer an
// "HPC" launch option at all, and why not when it can't. `partitions` drives
// a plain <select> on the client, scoped down to this user's PartitionAccess
// grants (see routes/admin/updatePartitionAccess.js) rather than the full
// admin-curated list - an empty list means either the cluster has no
// partition concept worth exposing, or this user hasn't been granted one,
// which `partitionsRequired` lets the client tell apart.
async function getSlurmAccess(req, res) {
    const username = req.cookies && req.cookies.Username;

    if (!username) {
        return res.status(403).json({ success: false, error: "Not authorized" });
    }

    try {
        return res.status(200).json({
            success: true,
            configured: isSlurmConfigured(),
            allowed: hasSlurmAccess(username),
            partitions: await getPartitionsForUser(username),
            partitionsRequired: getSlurmPartitions().length > 0,
        });
    } catch (err) {
        global.logger.error(err);
        return res.status(500).json({ success: false, error: "Error checking Slurm access" });
    }
}

// Resolves and validates req.body.partition against this user's
// PartitionAccess grants (narrowed to the admin-curated slurm_partitions
// list - see getPartitionsForUser). When the configured list is empty,
// partition selection isn't offered at all, so no partition is required or
// forwarded to sbatch. Otherwise a partition is required and must be one
// this specific user has been granted - this is the server-side half of
// "foolproof": the frontend only ever offers a <select> built from this
// same per-user list, but the backend can't trust that.
async function resolvePartition(username, req) {
    const configuredPartitions = getSlurmPartitions();

    if (configuredPartitions.length === 0) {
        return undefined;
    }

    const allowedPartitions = await getPartitionsForUser(username);

    if (allowedPartitions.length === 0) {
        const err = new Error("You do not have access to any Slurm partition. Contact an admin to request access.");
        err.statusCode = 403;
        throw err;
    }

    const partition = req.body.partition;

    if (!partition || !allowedPartitions.includes(partition)) {
        const err = new Error(`Invalid or missing Slurm partition - expected one of: ${allowedPartitions.join(", ")}`);
        err.statusCode = 400;
        throw err;
    }

    return partition;
}

// GET /api/v2/slurm/jobs - job history for the requesting user, across projects.
async function listSlurmJobs(req, res) {
    const username = req.cookies && req.cookies.Username;

    if (!username) {
        return res.status(403).json({ success: false, error: "Not authorized" });
    }

    try {
        const result = await queries.managed.listSlurmJobsForUser(username);

        return res.status(200).json({ success: true, jobs: (result && result.rows) || [] });
    } catch (err) {
        global.logger.error(err);
        return res.status(500).json({ success: false, error: "Error listing Slurm jobs" });
    }
}

// GET /api/v2/slurm/jobs/:slurmJobId - status of a single submitted job.
async function getSlurmJobStatus(req, res) {
    const username = req.cookies && req.cookies.Username;
    const { slurmJobId } = req.params;

    if (!username) {
        return res.status(403).json({ success: false, error: "Not authorized" });
    }

    try {
        const result = await queries.managed.getSlurmJob(slurmJobId);
        let job = result && result.row;

        if (!job || job.Username !== username) {
            return res.status(404).json({ success: false, error: "Job not found" });
        }

        // Refresh from the scheduler while the job hasn't reached a terminal
        // state yet. Nothing else in this app updates SlurmJobs.Status once
        // sbatch has queued it, so a status read is also the point where we
        // reconcile it against squeue/sacct.
        if (isSlurmConfigured() && !TERMINAL_STATUSES.has(job.Status)) {
            const runtimeStatus = await getSlurmJobRuntimeStatus(slurmJobId);

            if (runtimeStatus && runtimeStatus !== job.Status) {
                const updatedAt = new Date().toISOString();
                await queries.managed.updateSlurmJobStatus(slurmJobId, runtimeStatus, updatedAt);
                job = { ...job, Status: runtimeStatus, UpdatedAt: updatedAt };

                // Just transitioned into a terminal state - in "rsync" mode,
                // pull results (weights, logs) back from the submission
                // host so they're on local disk same as a locally-run job;
                // a no-op in "shared"/"none" mode (see
                // utils/slurmStaging.js). Best-effort: a failed fetch
                // shouldn't turn a successful job into an error response,
                // and the next status poll will retry it since nothing
                // here marks the fetch itself as done.
                if (TERMINAL_STATUSES.has(runtimeStatus)) {
                    try {
                        await slurmStaging.afterTerminal();
                    } catch (fetchErr) {
                        global.logger.error("Error fetching Slurm job results from remote:", fetchErr);
                    }

                    // getTrainingPage.js/getInferencePage.js classify a run by
                    // file markers written by the local `exec` launch path
                    // (done.log on success, <name>-error.log on failure) -
                    // Slurm's own --error= redirect creates that error log
                    // unconditionally for the life of the job, empty or not,
                    // so without this every Slurm run would show as FAILED
                    // regardless of outcome. Only need to add the success
                    // marker here; a real failure already has the (populated
                    // or not - the scheduler creates it either way) error
                    // log file the page already checks for.
                    if (runtimeStatus === "COMPLETED") {
                        try {
                            fs.writeFileSync(path.join(job.RunPath, "done.log"), "");
                        } catch (markerErr) {
                            global.logger.error("Error writing done.log marker for completed Slurm job:", markerErr);
                        }
                    }
                }
            }
        }

        return res.status(200).json({ success: true, job });
    } catch (err) {
        global.logger.error(err);
        return res.status(500).json({ success: false, error: "Error fetching Slurm job status" });
    }
}

// POST /api/v2/slurm/training-jobs - submit a training run to the HPC via
// `sbatch` instead of the local `exec` path in routes/training/run.js (or,
// for `training_type: "yolo"`, routes/training/yoloRun.js). Additive: both
// local-exec routes are untouched and keep working exactly as before for
// users who don't opt into the HPC launch option.
async function submitTrainingJob(req, res) {
    const username = req.cookies && req.cookies.Username;

    if (!username) {
        return res.status(403).json({ success: false, error: "Not authorized" });
    }

    if (!hasSlurmAccess(username)) {
        return res.status(403).json({ success: false, error: "Slurm access is not enabled for this user" });
    }

    if (!isSlurmConfigured()) {
        return res.status(400).json({ success: false, error: "Slurm is not configured on this server" });
    }

    let partition;
    try {
        partition = await resolvePartition(username, req);
    } catch (err) {
        return res.status(err.statusCode || 500).json({ success: false, error: err.message });
    }

    const trainingType = req.body.training_type;

    let submission;
    try {
        submission = trainingType === "yolo"
            ? await prepareYoloTrainingSubmission(req)
            : await prepareTrainingSubmission(req);
    } catch (err) {
        global.logger.error("Error preparing Slurm training job:", err);
        return res.status(err.statusCode || 500).json({ success: false, error: err.message });
    }

    try {
        const { slurmJobId } = await submitSbatchJob({ ...submission, partition });

        await queries.managed.recordSlurmJob(
            slurmJobId,
            username,
            submission.PName,
            submission.Admin,
            "training",
            submission.runPath,
            new Date().toISOString(),
            partition,
        );

        return res.status(200).json({ success: true, slurmJobId, runPath: submission.runPath });
    } catch (err) {
        global.logger.error("Error submitting Slurm training job:", err);
        return res.status(500).json({ success: false, error: "Error submitting Slurm job: " + err.message });
    }
}

// POST /api/v2/slurm/inference-jobs - submit an inference run to the HPC.
// Mirrors routes/inference/*.js (selected via req.body.inference_type: one
// of "yolo" | "megadetector" | "inception") but launches via `sbatch`
// instead of `exec`. Additive: the local-exec inference routes are
// untouched.
async function submitInferenceJob(req, res) {
    const username = req.cookies && req.cookies.Username;

    if (!username) {
        return res.status(403).json({ success: false, error: "Not authorized" });
    }

    if (!hasSlurmAccess(username)) {
        return res.status(403).json({ success: false, error: "Slurm access is not enabled for this user" });
    }

    if (!isSlurmConfigured()) {
        return res.status(400).json({ success: false, error: "Slurm is not configured on this server" });
    }

    let partition;
    try {
        partition = await resolvePartition(username, req);
    } catch (err) {
        return res.status(err.statusCode || 500).json({ success: false, error: err.message });
    }

    let submission;
    try {
        submission = await prepareInferenceSubmission(req);
    } catch (err) {
        global.logger.error("Error preparing Slurm inference job:", err);
        return res.status(err.statusCode || 500).json({ success: false, error: err.message });
    }

    try {
        const { slurmJobId } = await submitSbatchJob({ ...submission, partition });

        await queries.managed.recordSlurmJob(
            slurmJobId,
            username,
            submission.PName,
            submission.Admin,
            "inference",
            submission.runPath,
            new Date().toISOString(),
            partition,
        );

        return res.status(200).json({ success: true, slurmJobId, runPath: submission.runPath });
    } catch (err) {
        global.logger.error("Error submitting Slurm inference job:", err);
        return res.status(500).json({ success: false, error: "Error submitting Slurm job: " + err.message });
    }
}

module.exports = {
    getSlurmAccess,
    listSlurmJobs,
    getSlurmJobStatus,
    submitTrainingJob,
    submitInferenceJob,
};
