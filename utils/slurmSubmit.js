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

        const scriptPath = path.join(runPath, "slurm_submit.sh");
        const scriptContent = [
            "#!/bin/bash",
            `#SBATCH --job-name=${jobName}`,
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

// Best-effort live status lookup for a previously submitted job. `squeue`
// defaults to showing only pending/running jobs, so `--states=all` is needed
// to catch terminal states (completed/failed/cancelled) while the scheduler
// still remembers the job - that window is short and clusters vary on how
// long they keep it. `sacct` is the long-term fallback for jobs that have
// aged out of squeue entirely, but accounting storage is an optional Slurm
// feature some clusters run without, in which case `sacct` always errors and
// this just falls through to returning null. Returns null (never throws)
// when the scheduler can't be reached or the job id is unknown to it either
// way - callers should treat that as "no update available" and keep the
// last known DB status.
function getSlurmJobRuntimeStatus(slurmJobId) {
    return new Promise((resolve) => {
        const slurmBinPath = (global.configFile && global.configFile.slurm_bin_path) || "";

        if (!slurmBinPath) {
            return resolve(null);
        }

        const squeueBin = path.join(slurmBinPath, "squeue");

        execFile(squeueBin, ["-j", String(slurmJobId), "--states=all", "-h", "-o", "%T"], (err, stdout) => {
            const squeueStatus = !err && stdout && stdout.trim() ? stdout.trim().split("\n")[0] : null;

            if (squeueStatus) {
                return resolve(squeueStatus);
            }

            const sacctBin = path.join(slurmBinPath, "sacct");

            execFile(sacctBin, ["-j", String(slurmJobId), "-n", "-o", "State", "-X"], (sacctErr, sacctStdout) => {
                if (!sacctErr && sacctStdout && sacctStdout.trim()) {
                    return resolve(sacctStdout.trim().split("\n")[0].trim().split(" ")[0]);
                }

                resolve(null);
            });
        });
    });
}

module.exports = { submitSbatchJob, getSlurmJobRuntimeStatus };
