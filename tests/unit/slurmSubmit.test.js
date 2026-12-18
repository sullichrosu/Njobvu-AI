const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

jest.mock('child_process', () => ({
    execFile: jest.fn(),
}));

jest.mock('../../utils/slurmStaging', () => ({
    beforeSubmit: jest.fn().mockResolvedValue(undefined),
    afterTerminal: jest.fn().mockResolvedValue(undefined),
    toRemotePath: jest.fn((str) => str),
}));

const slurmStaging = require('../../utils/slurmStaging');
const {
    submitSbatchJob,
    getSlurmJobRuntimeStatus,
    getSlurmJobRuntimeDetails,
    cancelSlurmJob,
} = require('../../utils/slurmSubmit');

describe('utils/slurmSubmit', () => {
    let runPath;

    beforeEach(() => {
        jest.clearAllMocks();
        runPath = fs.mkdtempSync(path.join(os.tmpdir(), 'slurm-submit-test-'));
        global.configFile = { slurm_bin_path: '/opt/slurm/bin' };
        global.currentPath = '/home/fc/code/njobvu-ai/';
    });

    afterEach(() => {
        fs.rmSync(runPath, { recursive: true, force: true });
        global.configFile = undefined;
        global.currentPath = undefined;
    });

    describe('submitSbatchJob', () => {
        it('rejects when Slurm is not configured', async () => {
            global.configFile = { slurm_bin_path: '' };

            await expect(submitSbatchJob({
                jobName: 'job', command: 'echo hi', runPath, logFile: `${runPath}/log`, errFile: `${runPath}/err`,
            })).rejects.toThrow(/not configured/);

            expect(execFile).not.toHaveBeenCalled();
        });

        it('writes an sbatch script and parses the returned job id', async () => {
            execFile.mockImplementation((bin, args, cb) => cb(null, 'Submitted batch job 4242\n', ''));

            const result = await submitSbatchJob({
                jobName: 'my_job', command: 'python3 train.py', runPath, logFile: `${runPath}/log`, errFile: `${runPath}/err`,
            });

            expect(result.slurmJobId).toBe('4242');
            expect(execFile).toHaveBeenCalledWith(
                path.join('/opt/slurm/bin', 'sbatch'),
                [path.join(runPath, 'slurm_submit.sh')],
                expect.any(Function),
            );

            const scriptContent = fs.readFileSync(path.join(runPath, 'slurm_submit.sh'), 'utf8');
            expect(scriptContent).toContain('#SBATCH --job-name=my_job');
            expect(scriptContent).toContain('python3 train.py');
        });

        it('adds an #SBATCH --partition line when a partition is given', async () => {
            execFile.mockImplementation((bin, args, cb) => cb(null, 'Submitted batch job 4242\n', ''));

            await submitSbatchJob({
                jobName: 'my_job', command: 'python3 train.py', runPath, logFile: `${runPath}/log`, errFile: `${runPath}/err`, partition: 'gpu',
            });

            const scriptContent = fs.readFileSync(path.join(runPath, 'slurm_submit.sh'), 'utf8');
            expect(scriptContent).toContain('#SBATCH --partition=gpu');
        });

        it('omits the partition line when no partition is given', async () => {
            execFile.mockImplementation((bin, args, cb) => cb(null, 'Submitted batch job 4242\n', ''));

            await submitSbatchJob({
                jobName: 'my_job', command: 'python3 train.py', runPath, logFile: `${runPath}/log`, errFile: `${runPath}/err`,
            });

            const scriptContent = fs.readFileSync(path.join(runPath, 'slurm_submit.sh'), 'utf8');
            expect(scriptContent).not.toContain('--partition');
        });

        it('rejects when sbatch exits with an error', async () => {
            execFile.mockImplementation((bin, args, cb) => cb(new Error('boom'), '', 'sbatch: error: bad partition'));

            await expect(submitSbatchJob({
                jobName: 'job', command: 'echo hi', runPath, logFile: `${runPath}/log`, errFile: `${runPath}/err`,
            })).rejects.toThrow('sbatch: error: bad partition');
        });

        it('rejects when sbatch output cannot be parsed for a job id', async () => {
            execFile.mockImplementation((bin, args, cb) => cb(null, 'something unexpected', ''));

            await expect(submitSbatchJob({
                jobName: 'job', command: 'echo hi', runPath, logFile: `${runPath}/log`, errFile: `${runPath}/err`,
            })).rejects.toThrow(/Could not parse Slurm job id/);
        });

        it('runs the staging pre-flight (slurmStaging.beforeSubmit) before calling sbatch', async () => {
            const callOrder = [];
            slurmStaging.beforeSubmit.mockImplementation(() => {
                callOrder.push('beforeSubmit');
                return Promise.resolve();
            });
            execFile.mockImplementation((bin, args, cb) => {
                callOrder.push('sbatch');
                cb(null, 'Submitted batch job 4242\n', '');
            });

            await submitSbatchJob({
                jobName: 'my_job', command: 'python3 train.py', runPath, logFile: `${runPath}/log`, errFile: `${runPath}/err`,
            });

            expect(callOrder).toEqual(['beforeSubmit', 'sbatch']);
        });

        it('rewrites command/logFile/errFile onto the submission host via slurmStaging.toRemotePath', async () => {
            slurmStaging.toRemotePath.mockImplementation((str) => str.split('/home/fc/code/njobvu-ai/').join('/home/fc/Njobvu-AI/'));
            execFile.mockImplementation((bin, args, cb) => cb(null, 'Submitted batch job 7\n', ''));

            await submitSbatchJob({
                jobName: 'my_job',
                command: '/home/fc/code/njobvu-ai/controllers/inference/megadetector.py',
                runPath,
                logFile: '/home/fc/code/njobvu-ai/public/projects/p/sbatch.out',
                errFile: '/home/fc/code/njobvu-ai/public/projects/p/err.log',
            });

            const scriptContent = fs.readFileSync(path.join(runPath, 'slurm_submit.sh'), 'utf8');

            expect(scriptContent).toContain('/home/fc/Njobvu-AI/controllers/inference/megadetector.py');
            expect(scriptContent).toContain('--output=/home/fc/Njobvu-AI/public/projects/p/sbatch.out');
            expect(scriptContent).toContain('--error=/home/fc/Njobvu-AI/public/projects/p/err.log');
            expect(scriptContent).not.toContain('/home/fc/code/njobvu-ai');
        });

        it('sanitizes whitespace and special characters in jobName', async () => {
            execFile.mockImplementation((bin, args, cb) => cb(null, 'Submitted batch job 4242\n', ''));

            await submitSbatchJob({
                jobName: 'train my proj!@123', command: 'python3 train.py', runPath, logFile: `${runPath}/log`, errFile: `${runPath}/err`,
            });

            const scriptContent = fs.readFileSync(path.join(runPath, 'slurm_submit.sh'), 'utf8');
            expect(scriptContent).toContain('#SBATCH --job-name=train_my_proj_123');
        });

        it('propagates a staging pre-flight failure without calling sbatch', async () => {
            slurmStaging.beforeSubmit.mockRejectedValueOnce(new Error('Shared mount check failed'));

            await expect(submitSbatchJob({
                jobName: 'my_job', command: 'python3 train.py', runPath, logFile: `${runPath}/log`, errFile: `${runPath}/err`,
            })).rejects.toThrow('Shared mount check failed');

            expect(execFile).not.toHaveBeenCalled();
        });
    });

    describe('getSlurmJobRuntimeStatus', () => {
        it('resolves null when Slurm is not configured', async () => {
            global.configFile = { slurm_bin_path: '' };

            const status = await getSlurmJobRuntimeStatus('123');

            expect(status).toBeNull();
            expect(execFile).not.toHaveBeenCalled();
        });

        it('returns the squeue status when the job is still queued/running', async () => {
            execFile.mockImplementation((bin, args, cb) => cb(null, 'RUNNING\n'));

            const status = await getSlurmJobRuntimeStatus('123');

            expect(status).toBe('RUNNING');
            expect(execFile).toHaveBeenCalledTimes(1);
        });

        it('falls back to sacct once the job has left the queue', async () => {
            execFile
                .mockImplementationOnce((bin, args, cb) => cb(new Error('not found'), ''))
                .mockImplementationOnce((bin, args, cb) => cb(null, 'COMPLETED\n'));

            const status = await getSlurmJobRuntimeStatus('123');

            expect(status).toBe('COMPLETED');
            expect(execFile).toHaveBeenCalledTimes(2);
        });

        it('resolves null when neither squeue nor sacct know about the job', async () => {
            execFile
                .mockImplementationOnce((bin, args, cb) => cb(new Error('not found'), ''))
                .mockImplementationOnce((bin, args, cb) => cb(new Error('not found'), ''));

            const status = await getSlurmJobRuntimeStatus('123');

            expect(status).toBeNull();
        });
    });

    describe('getSlurmJobRuntimeDetails', () => {
        it('parses status and runtime from squeue %T|%M output', async () => {
            execFile.mockImplementation((bin, args, cb) => cb(null, 'RUNNING|1:23:45\n'));

            const details = await getSlurmJobRuntimeDetails('123');

            expect(details).toEqual({ status: 'RUNNING', runtime: '1:23:45' });
        });

        it('falls back to sacct State|Elapsed when squeue has no record', async () => {
            execFile
                .mockImplementationOnce((bin, args, cb) => cb(new Error('not found'), ''))
                .mockImplementationOnce((bin, args, cb) => cb(null, 'COMPLETED|00:12:34|\n'));

            const details = await getSlurmJobRuntimeDetails('123');

            expect(details).toEqual({ status: 'COMPLETED', runtime: '00:12:34' });
        });
    });

    describe('cancelSlurmJob', () => {
        it('rejects when Slurm is not configured', async () => {
            global.configFile = { slurm_bin_path: '' };

            await expect(cancelSlurmJob('123')).rejects.toThrow(/not configured/);
            expect(execFile).not.toHaveBeenCalled();
        });

        it('rejects invalid job ids', async () => {
            await expect(cancelSlurmJob('--help')).rejects.toThrow(/Invalid Slurm job id/);
            await expect(cancelSlurmJob('123; rm -rf /')).rejects.toThrow(/Invalid Slurm job id/);
            expect(execFile).not.toHaveBeenCalled();
        });

        it('invokes scancel with the job id', async () => {
            execFile.mockImplementation((bin, args, cb) => cb(null, '', ''));

            const result = await cancelSlurmJob('4242');

            expect(result).toEqual({ slurmJobId: '4242' });
            expect(execFile).toHaveBeenCalledWith(
                path.join('/opt/slurm/bin', 'scancel'),
                ['4242'],
                expect.any(Function),
            );
        });

        it('rejects with stderr when scancel fails', async () => {
            execFile.mockImplementation((bin, args, cb) => cb(new Error('boom'), '', 'scancel: error: Invalid job id specified'));

            await expect(cancelSlurmJob('999')).rejects.toThrow('scancel: error: Invalid job id specified');
        });
    });
});
