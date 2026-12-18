const defaultFs = require("fs");
const path = require("path");

function ensureDir(dirPath, fsLib) {
    if (!fsLib.existsSync(dirPath)) {
        fsLib.mkdirSync(dirPath, { recursive: true });
    }
}

function ensureFile(filePath, fsLib) {
    if (!fsLib.existsSync(filePath)) {
        if (typeof fsLib.writeFileSync === "function") {
            fsLib.writeFileSync(filePath, "");
        } else if (typeof fsLib.writeFile === "function") {
            fsLib.writeFile(filePath, "", () => {});
        }
    }
}

/**
 * Idempotently creates the training directory structure (`training/`,
 * `training/logs`, `training/python`, `training/weights`, and path files)
 * so missing subdirectories never cause ENOENT crashes even when `training/`
 * already partially exists.
 */
function ensureTrainingDirs(projectPath, fsLib = defaultFs) {
    const trainingPath = path.join(projectPath, "training");
    const logsPath = path.join(trainingPath, "logs");
    const pythonPath = path.join(trainingPath, "python");
    const weightsPath = path.join(trainingPath, "weights");
    const pathsFile = path.join(trainingPath, "Paths.txt");
    const darknetPathsFile = path.join(trainingPath, "darknetPaths.txt");
    const yolovxPathsFile = path.join(trainingPath, "yolovxPaths.txt");

    ensureDir(trainingPath, fsLib);
    ensureDir(logsPath, fsLib);
    ensureDir(pythonPath, fsLib);
    ensureDir(weightsPath, fsLib);

    ensureFile(pathsFile, fsLib);
    ensureFile(darknetPathsFile, fsLib);
    ensureFile(yolovxPathsFile, fsLib);

    return {
        trainingPath,
        logsPath,
        pythonPath,
        weightsPath,
        pathsFile,
        darknetPathsFile,
        yolovxPathsFile,
    };
}

module.exports = {
    ensureTrainingDirs,
};
