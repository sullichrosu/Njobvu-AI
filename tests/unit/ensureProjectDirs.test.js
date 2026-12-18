const fs = require("fs");
const os = require("os");
const path = require("path");
const { ensureTrainingDirs } = require("../../utils/ensureProjectDirs");

describe("utils/ensureProjectDirs", () => {
    let tmpDir;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ensure-training-dirs-"));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("creates training/python and sibling training directories even when training/ already partially exists", () => {
        const trainingDir = path.join(tmpDir, "training");
        const logsDir = path.join(trainingDir, "logs");
        fs.mkdirSync(logsDir, { recursive: true });

        expect(fs.existsSync(path.join(trainingDir, "python"))).toBe(false);

        const dirs = ensureTrainingDirs(tmpDir);

        expect(fs.existsSync(dirs.trainingPath)).toBe(true);
        expect(fs.existsSync(dirs.logsPath)).toBe(true);
        expect(fs.existsSync(dirs.pythonPath)).toBe(true);
        expect(fs.existsSync(dirs.weightsPath)).toBe(true);
        expect(fs.existsSync(dirs.pathsFile)).toBe(true);
        expect(fs.existsSync(dirs.darknetPathsFile)).toBe(true);
        expect(fs.existsSync(dirs.yolovxPathsFile)).toBe(true);
    });
});
