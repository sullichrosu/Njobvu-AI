const path = require('path');
const fs = require('fs');
const os = require('os');

describe('utils/config - Environment & File Configuration Loader', () => {
    const originalEnv = process.env;
    let tempDirs = [];

    beforeEach(() => {
        jest.resetModules();
        process.env = { ...originalEnv };
        delete process.env.DEFAULT_PYTHON_PATH;
        delete process.env.CONFIG_DEFAULT_PYTHON_PATH;
        delete process.env.DEFAULT_PYTHON_VENV_PATH;
        delete process.env.CONFIG_DEFAULT_PYTHON_VENV_PATH;
        delete process.env.VIRTUAL_ENV;
        delete process.env.CONFIG_JSON;
    });

    afterEach(() => {
        for (const dir of tempDirs) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
        tempDirs = [];
    });

    afterAll(() => {
        process.env = originalEnv;
    });

    it('should load default configuration when no environment variables are set', () => {
        delete process.env.PORT;
        delete process.env.CONFIG_PORT;
        delete process.env.OLLAMA_URL;
        delete process.env.CONFIG_OLLAMA_URL;
        delete process.env.CONFIG_JSON;

        const config = require('../../utils/config');
        const reloaded = config.loadConfig();

        expect(reloaded).toHaveProperty('port');
        expect(reloaded).toHaveProperty('hostname');
        expect(reloaded).toHaveProperty('ollama_url');
        expect(reloaded).toHaveProperty('default_python_path');
    });

    it('should override configuration via standard environment variables (PORT, OLLAMA_URL)', () => {
        process.env.PORT = '8080';
        process.env.OLLAMA_URL = 'http://custom-ollama:11434';
        process.env.DEFAULT_PYTHON_PATH = '/custom/bin/python3';

        const config = require('../../utils/config');
        const loaded = config.loadConfig();

        expect(loaded.port).toBe(8080);
        expect(loaded.ollama_url).toBe('http://custom-ollama:11434');
        expect(loaded.default_python_path).toBe('/custom/bin/python3');
    });

    it('should override configuration via CONFIG_ prefixed environment variables', () => {
        process.env.CONFIG_PORT = '9090';
        process.env.CONFIG_OLLAMA_URL = 'http://config-ollama:11434';
        process.env.CONFIG_TRAINING_MAX_BUFFER_SIZE = '10';

        const config = require('../../utils/config');
        const loaded = config.loadConfig();

        expect(loaded.port).toBe(9090);
        expect(loaded.ollama_url).toBe('http://config-ollama:11434');
        expect(loaded.training_max_buffer_size).toBe(10);
    });

    it('should override configuration via CONFIG_JSON environment variable', () => {
        process.env.CONFIG_JSON = JSON.stringify({
            port: 4000,
            ollama_default_model: 'llama3:70b',
            custom_option: 'test-value'
        });

        const config = require('../../utils/config');
        const loaded = config.loadConfig();

        expect(loaded.port).toBe(4000);
        expect(loaded.ollama_default_model).toBe('llama3:70b');
        expect(loaded.custom_option).toBe('test-value');
    });

    it('should parse arbitrary CONFIG_<KEY> environment variables', () => {
        process.env.CONFIG_FEATURE_FLAG = 'enabled';

        const config = require('../../utils/config');
        const loaded = config.loadConfig();

        expect(loaded.feature_flag).toBe('enabled');
    });

    it('should use active VIRTUAL_ENV python when DEFAULT_PYTHON_PATH is not explicitly set', () => {
        const venvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'njobvu-venv-'));
        tempDirs.push(venvDir);
        const binDir = path.join(venvDir, 'bin');
        fs.mkdirSync(binDir, { recursive: true });
        const venvPython = path.join(binDir, 'python3');
        fs.writeFileSync(venvPython, '#!/bin/sh\n', { mode: 0o755 });

        process.env.VIRTUAL_ENV = venvDir;

        const config = require('../../utils/config');
        const loaded = config.loadConfig();

        expect(loaded.default_python_path).toBe(venvPython);
    });

    it('should use DEFAULT_PYTHON_VENV_PATH over VIRTUAL_ENV when configured', () => {
        const activeVenvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'njobvu-active-venv-'));
        const configuredVenvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'njobvu-cfg-venv-'));
        tempDirs.push(activeVenvDir, configuredVenvDir);

        fs.mkdirSync(path.join(activeVenvDir, 'bin'), { recursive: true });
        fs.writeFileSync(path.join(activeVenvDir, 'bin', 'python3'), '#!/bin/sh\n', { mode: 0o755 });

        fs.mkdirSync(path.join(configuredVenvDir, 'bin'), { recursive: true });
        const configuredPython = path.join(configuredVenvDir, 'bin', 'python');
        fs.writeFileSync(configuredPython, '#!/bin/sh\n', { mode: 0o755 });

        process.env.VIRTUAL_ENV = activeVenvDir;
        process.env.DEFAULT_PYTHON_VENV_PATH = configuredVenvDir;

        const config = require('../../utils/config');
        const loaded = config.loadConfig();

        expect(loaded.default_python_path).toBe(configuredPython);
    });

    it('should respect explicit DEFAULT_PYTHON_PATH over VIRTUAL_ENV and DEFAULT_PYTHON_VENV_PATH', () => {
        const venvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'njobvu-explicit-venv-'));
        tempDirs.push(venvDir);
        fs.mkdirSync(path.join(venvDir, 'bin'), { recursive: true });
        fs.writeFileSync(path.join(venvDir, 'bin', 'python3'), '#!/bin/sh\n', { mode: 0o755 });

        process.env.VIRTUAL_ENV = venvDir;
        process.env.DEFAULT_PYTHON_VENV_PATH = venvDir;
        process.env.DEFAULT_PYTHON_PATH = '/explicit/python3';

        const config = require('../../utils/config');
        const loaded = config.loadConfig();

        expect(loaded.default_python_path).toBe('/explicit/python3');
    });
});
