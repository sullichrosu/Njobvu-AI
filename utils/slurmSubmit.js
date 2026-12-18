const path = require("path");
const fs = require("fs");
const { execFile } = require("child_process");
const slurmStaging = require("./slurmStaging");

// Submits a shell command to the HPC scheduler via `sbatch` instead of
// running it in-process with `exec`. Uses execFile (argv array, no shell)
// so job names / paths built from user-influenced project data can't be
// interpreted as shell metacharacters.
async function submitSbatchJob({ jobName, command, runPath, logFile, errFile, partition }) {
    // Mode-dependent pre-flight: mirrors public/projects onto the
    // submission host in "rsync" mode, or verifies a real shared mount is
    // actually visible there in "shared" mode. No-op in "none" mode.
    await slurmStaging.beforeSubmit();

    // `command`/`logFile`/`errFile` are built entirely out of
    // global.currentPath-rooted strings (see utils/slurm*Job.js) - rewrite
    // them onto the submission host's app root before they're baked into
    // the script below, since that's what actually gets read remotely.
    // No-op in "none" mode, or when the two roots are already the same path.
    command = slurmStaging.toRemotePath(command);
    logFile = slurmStaging.toRemotePath(logFile);
    errFile = slurmStaging.toRemotePath(errFile);

    return new Promise((resolve, reject) => {
        const slurmBinPath = (global.configFile && global.configFile.slurm_bin_path) || "";

        if (!slurmBinPath) {
            return reject(new Error("Slurm is not configured (slurm_bin_path is not set)"));
        }

        const safeJobName = String(jobName || "njobvu_job")
            .trim()
            .replace(/[^a-zA-Z0-9._-]+/g, "_") || "njobvu_job";

        const scriptPath = path.join(runPath, "slurm_submit.sh");
        const scriptContent = [
            "#!/bin/bash",
            `#SBATCH --job-name=${safeJobName}`,
            ...(partition ? [`#SBATCH --partition=${partition}`] : []),
            `#SBATCH --output=${logFile}`,
            `#SBATCH --error=${errFile}`,
            "",
            command,
            "",
        ].join("\n");

        try {
            fs.writeFileSync(scriptPath, scriptContent, { mode: 0o755 });
        } catch (err) {
            return reject(err);
        }

        const sbatchBin = path.join(slurmBinPath, "sbatch");

        execFile(sbatchBin, [scriptPath], (err, stdout, stderr) => {
            if (err) {
                return reject(new Error((stderr && stderr.trim()) || err.message));
            }

            const match = /Submitted batch job (\d+)/.exec(stdout || "");
            if (!match) {
                return reject(new Error(`Could not parse Slurm job id from sbatch output: ${(stdout || "").trim()}`));
            }

            resolve({ slurmJobId: match[1], scriptPath, raw: stdout.trim() });
        });
    });
}

// Best-effort live status + runtime lookup for a previously submitted job.
// Queries `squeue` for `State|TimeUsed` (`%T|%M`), falling back to `sacct`
// (`State|Elapsed` with `-P`) once the job has aged out of squeue. Returns
// `{ status, runtime }` or `null` when unknown/unreachable.
function getSlurmJobRuntimeDetails(slurmJobId) {
    return new Promise((resolve) => {
        const slurmBinPath = (global.configFile && global.configFile.slurm_bin_path) || "";

        if (!slurmBinPath) {
            return resolve(null);
        }

        const squeueBin = path.join(slurmBinPath, "squeue");

        execFile(squeueBin, ["-j", String(slurmJobId), "--states=all", "-h", "-o", "%T|%M"], (err, stdout) => {
            const firstLine = !err && stdout && stdout.trim() ? stdout.trim().split("\n")[0] : null;

            if (firstLine) {
                const parts = firstLine.split("|");
                const squeueStatus = parts[0] ? parts[0].trim() : null;
                const squeueRuntime = parts[1] ? parts[1].trim() : null;

                if (squeueStatus) {
                    return resolve({ status: squeueStatus, runtime: squeueRuntime || null });
                }
            }

            const sacctBin = path.join(slurmBinPath, "sacct");

            execFile(sacctBin, ["-j", String(slurmJobId), "-n", "-o", "State,Elapsed", "-P", "-X"], (sacctErr, sacctStdout) => {
                if (!sacctErr && sacctStdout && sacctStdout.trim()) {
                    const line = sacctStdout.trim().split("\n")[0].trim();
                    const parts = line.split("|");
                    const stateRaw = parts[0] ? parts[0].trim() : "";
                    const sacctStatus = stateRaw ? stateRaw.split(" ")[0] : null;
                    const sacctRuntime = parts[1] ? parts[1].trim() : null;

                    if (sacctStatus) {
                        return resolve({ status: sacctStatus, runtime: sacctRuntime || null });
                    }
                }

                resolve(null);
            });
        });
    });
}

function getSlurmJobRuntimeStatus(slurmJobId) {
    return getSlurmJobRuntimeDetails(slurmJobId).then((details) => (details ? details.status : null));
}

// Cancels a submitted Slurm job via `scancel`. Rejects if Slurm is not
// configured, the job ID is invalid, or `scancel` exits with an error.
function cancelSlurmJob(slurmJobId) {
    return new Promise((resolve, reject) => {
        const slurmBinPath = (global.configFile && global.configFile.slurm_bin_path) || "";

        if (!slurmBinPath) {
            return reject(new Error("Slurm is not configured (slurm_bin_path is not set)"));
        }

        const jobIdStr = String(slurmJobId || "").trim();
        if (!jobIdStr || !/^[A-Za-z0-9_.-]+$/.test(jobIdStr) || jobIdStr.startsWith("-")) {
            return reject(new Error("Invalid Slurm job id"));
        }

        const scancelBin = path.join(slurmBinPath, "scancel");

        execFile(scancelBin, [jobIdStr], (err, stdout, stderr) => {
            if (err) {
                return reject(new Error((stderr && stderr.trim()) || err.message));
            }

            resolve({ slurmJobId: jobIdStr });
        });
    });
}

module.exports = {
    submitSbatchJob,
    getSlurmJobRuntimeStatus,
    getSlurmJobRuntimeDetails,
    cancelSlurmJob,
};
