const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");

// Bridges the gap between the Njobvu server's disk and the Slurm
// submission host's disk when they're two separate machines. Three modes,
// set via `slurm_staging.mode` in config.json:
//
//   "none"   - no shared storage assumed. Every absolute path baked into a
//              generated command/logFile/errFile has to already resolve
//              identically wherever the job actually runs - nothing here
//              helps or checks that.
//   "shared" - a real shared mount already exists between the workstation
//              and the cluster (e.g. NFS). There's nothing to copy - a
//              write on one side is immediately visible on the other,
//              because it's the same file. All this mode does is verify
//              that assumption before every submission, so a
//              misconfigured mount fails with a clear error up front
//              instead of a cryptic "file not found" deep inside a job.
//   "rsync"  - no shared mount (the homelab-over-Tailscale case). Fake one
//              by mirroring public/projects to `slurm_staging.remote_root`
//              before every submission, and pulling it back once a job
//              reaches a terminal state. `rsync` only transfers deltas, so
//              re-running this every time is cheap once the remote side is
//              warm.
//
// In both "shared" and "rsync" modes, `remote_root` is the submission
// host's equivalent of `global.currentPath` - not necessarily the same
// absolute path (a real deployment's local checkout and its HPC-side
// counterpart routinely live at different paths). toRemotePath() rewrites
// any `global.currentPath`-rooted string (the generated sbatch command,
// --output/--error paths) onto `remote_root` before it's sent over; nothing
// else in the training/inference builders needs to know the submission
// host's layout.
//
// getStagingMode() reflects the raw `mode` value the operator asked for,
// independent of whether ssh_destination/ssh_key/remote_root are actually
// filled in - isFullyConfigured() answers that separately. Conflating the
// two used to mean setting mode: "rsync" with blank connection fields
// silently behaved exactly like mode: "none" (submission would fall
// through to an un-staged sbatch call and fail with the same opaque
// "Unable to open file" this feature exists to fix) - beforeSubmit() below
// now rejects that combination loudly instead.
function getStagingMode() {
    const staging = global.configFile && global.configFile.slurm_staging;
    const mode = staging && staging.mode;

    return mode === "shared" || mode === "rsync" ? mode : "none";
}

function isFullyConfigured() {
    const staging = global.configFile && global.configFile.slurm_staging;

    return !!(staging && staging.ssh_destination && staging.ssh_key && staging.remote_root);
}

function sshCommand() {
    const staging = global.configFile.slurm_staging;

    return `ssh -i ${staging.ssh_key} -o StrictHostKeyChecking=accept-new`;
}

function runRsync(subpath, direction) {
    const staging = global.configFile.slurm_staging;
    const local = path.join(global.currentPath, subpath) + "/";
    const remote = `${staging.ssh_destination}:${path.join(staging.remote_root, subpath)}/`;
    const [src, dest] = direction === "push" ? [local, remote] : [remote, local];

    // --no-owner/--no-group: the local dev user and the user Slurm jobs
    // actually run as on the submission host are different identities (and
    // on clusters where jobs run as root, sbatch's own --output/--error
    // files come back root-owned) - trying to preserve ownership across
    // that boundary doesn't just fail to help, it makes every later rsync
    // in the opposite direction fail outright, since the non-root SSH user
    // can't chgrp/chown a file it doesn't own.
    return new Promise((resolve, reject) => {
        execFile("rsync", ["-az", "--no-owner", "--no-group", "-e", sshCommand(), src, dest], (err, stdout, stderr) => {
            if (err) {
                return reject(new Error((stderr && stderr.trim()) || err.message));
            }

            resolve();
        });
    });
}

// Push project data (images, labels, weights, and the freshly-written
// slurm_submit.sh/logs dir) to the submission host before sbatch is called.
function stageProjectsToRemote() {
    return runRsync("public/projects", "push");
}

// Pull results (trained weights, run logs) back once a job reaches a
// terminal state, so the local app/UI can read them same as a local run.
function fetchProjectsFromRemote() {
    return runRsync("public/projects", "pull");
}

// Writes a small sentinel file into public/projects locally, then SSHes
// into the submission host and reads it back from the equivalent path
// under remote_root. If the mount is real, the submission host sees the
// exact byte this process just wrote - no copying involved. Cleans up with
// a single local unlink: on a true shared mount, that's the same inode on
// both ends, so there's nothing left to clean up remotely.
function verifySharedMount() {
    const staging = global.configFile.slurm_staging;
    const subpath = path.join("public/projects", `.slurm_staging_check_${process.pid}_${Date.now()}`);
    const localPath = path.join(global.currentPath, subpath);
    const remotePath = path.join(staging.remote_root, subpath);
    const token = `ok-${Date.now()}`;

    fs.writeFileSync(localPath, token);

    return new Promise((resolve, reject) => {
        execFile("ssh", ["-i", staging.ssh_key, "-o", "StrictHostKeyChecking=accept-new", staging.ssh_destination, "cat", remotePath], (err, stdout) => {
            let cleanupErr = null;

            try {
                fs.unlinkSync(localPath);
            } catch (unlinkErr) {
                cleanupErr = unlinkErr;
            }

            if (err || (stdout || "").trim() !== token) {
                return reject(new Error(
                    `Shared mount check failed - ${remotePath} is not visible from ${staging.ssh_destination}. `
                    + "Is slurm_staging.remote_root actually mounted there?",
                ));
            }

            if (cleanupErr) {
                return reject(cleanupErr);
            }

            resolve();
        });
    });
}

// Rewrites every occurrence of `global.currentPath` in `str` onto
// `remote_root` instead - the generated sbatch command and its
// --output/--error paths are built entirely out of `global.currentPath`-
// rooted strings (see utils/slurm*Job.js), so this is the one place that
// needs to know the submission host's app root differs from the local one.
// A no-op in "none" mode, or when staging isn't fully configured (there's
// nothing to rewrite onto in that case, and beforeSubmit() already refuses
// the submission before this would run for real).
function toRemotePath(str) {
    const mode = getStagingMode();

    if (mode === "none" || !isFullyConfigured()) {
        return str;
    }

    const staging = global.configFile.slurm_staging;

    return str.split(global.currentPath).join(staging.remote_root + "/");
}

// Call before every sbatch submission. Mode-dispatches to the right
// pre-flight behavior; a no-op in "none" mode. Throws - refusing the
// submission - rather than silently skipping staging when a mode is
// requested but ssh_destination/ssh_key/remote_root aren't all set, so a
// half-filled-in config fails immediately with a clear reason instead of
// reproducing the generic sbatch "Unable to open file" error further down.
async function beforeSubmit() {
    const mode = getStagingMode();

    if (mode === "none") {
        return;
    }

    if (!isFullyConfigured()) {
        throw new Error(
            `slurm_staging.mode is "${mode}" but ssh_destination/ssh_key/remote_root are not all set in config.json - `
            + "fill them in, or set mode back to \"none\" if staging isn't ready yet.",
        );
    }

    if (mode === "rsync") {
        await stageProjectsToRemote();
    } else {
        await verifySharedMount();
    }
}

// Call once a job's status has just transitioned into a terminal state.
// Only "rsync" mode needs to do anything here - "shared" mode's results
// were never anywhere else to begin with. Silently skips (rather than
// throwing) when misconfigured: beforeSubmit() already would have rejected
// the submission itself in that case, so a job reaching a terminal state
// at all means it was fully configured at submit time; this is just
// defensive against config changing mid-flight.
async function afterTerminal() {
    if (getStagingMode() === "rsync" && isFullyConfigured()) {
        await fetchProjectsFromRemote();
    }
}

module.exports = {
    getStagingMode,
    isFullyConfigured,
    toRemotePath,
    stageProjectsToRemote,
    fetchProjectsFromRemote,
    verifySharedMount,
    beforeSubmit,
    afterTerminal,
};
