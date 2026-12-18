const fs = require('fs');
const path = require('path');

// Default configuration fallback
const defaultConfig = {
    port: 3000,
    hostname: "http://localhost",
    default_python_path: "/usr/bin/python3",
    default_python_venv_path: "",
    default_darknet_path: "/usr/local/darknet",
    default_yolo_path: "/usr/local/bin/yolo",
    ollama_url: "http://localhost:11434",
    ollama_default_model: "gemma4:14b",
    default_7z_path: "/usr/bin/7z",
    training_max_buffer_size: 5,
    ssl_key_path: "",
    ssl_cert_path: "",
    chat_required_role: "user"
};

// Numeric fields that should be parsed as integers
const numericFields = new Set(['port', 'training_max_buffer_size']);

/**
 * Resolves a Python executable path from either a direct executable path
 * or a virtual environment root directory. Intentionally avoids realpath()
 * so venv symlinks (e.g. .venv/bin/python3 -> /usr/bin/python) keep their
 * venv argv[0] prefix and site-packages.
 */
function findVenvPython(venvPath) {
    if (!venvPath || typeof venvPath !== 'string') {
        return null;
    }
    const trimmed = venvPath.trim();
    if (!trimmed) {
        return null;
    }

    try {
        if (fs.existsSync(trimmed) && fs.statSync(trimmed).isFile()) {
            return trimmed;
        }
    } catch (err) {
        return null;
    }

    const candidates = [
        path.join(trimmed, 'bin', 'python3'),
        path.join(trimmed, 'bin', 'python'),
        path.join(trimmed, 'Scripts', 'python.exe'),
        path.join(trimmed, 'Scripts', 'python'),
    ];

    for (const candidate of candidates) {
        try {
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
                return candidate;
            }
        } catch (err) {
            // ignore inaccessible candidates
        }
    }

    return null;
}

function loadConfig() {
    let fileConfig = {};
    let hasExplicitConfigFilePython = false;
    const rootDir = path.join(__dirname, '..');
    const configPath = path.join(rootDir, 'config.json');
    const exampleConfigPath = path.join(rootDir, 'config.example.json');

    if (fs.existsSync(configPath)) {
        try {
            const raw = fs.readFileSync(configPath, 'utf8');
            fileConfig = JSON.parse(raw);
            hasExplicitConfigFilePython =
                typeof fileConfig.default_python_path === 'string' &&
                fileConfig.default_python_path.trim() !== '';
        } catch (err) {
            console.error(`Warning: Failed to parse config.json: ${err.message}`);
        }
    } else if (fs.existsSync(exampleConfigPath)) {
        try {
            const raw = fs.readFileSync(exampleConfigPath, 'utf8');
            fileConfig = JSON.parse(raw);
        } catch (err) {
            console.error(`Warning: Failed to parse config.example.json: ${err.message}`);
        }
    }

    const config = { ...defaultConfig, ...fileConfig };
    let hasExplicitEnvPython = false;

    // Support CONFIG_JSON env var for passing a full JSON string
    if (process.env.CONFIG_JSON) {
        try {
            const parsedJson = JSON.parse(process.env.CONFIG_JSON);
            if (typeof parsedJson.default_python_path === 'string' && parsedJson.default_python_path.trim() !== '') {
                hasExplicitEnvPython = true;
            }
            Object.assign(config, parsedJson);
        } catch (err) {
            console.error(`Warning: Failed to parse CONFIG_JSON env var: ${err.message}`);
        }
    }

    // Process environment variable overrides for known keys
    const knownKeys = Object.keys(config);
    for (const key of knownKeys) {
        const envCandidates = [
            `CONFIG_${key.toUpperCase()}`,
            key.toUpperCase(),
            `CONFIG_${key}`,
            key
        ];

        for (const envName of envCandidates) {
            if (process.env[envName] !== undefined && process.env[envName] !== '') {
                const val = process.env[envName];
                if (numericFields.has(key)) {
                    const parsed = parseInt(val, 10);
                    if (!isNaN(parsed)) {
                        config[key] = parsed;
                    }
                } else {
                    config[key] = val;
                    if (key === 'default_python_path') {
                        hasExplicitEnvPython = true;
                    }
                }
                break;
            }
        }
    }

    // Process any arbitrary CONFIG_<KEY> env vars (e.g. CONFIG_CUSTOM_SETTING)
    for (const envKey of Object.keys(process.env)) {
        if (envKey.startsWith('CONFIG_') && envKey !== 'CONFIG_JSON') {
            const keyLower = envKey.slice(7).toLowerCase();
            if (config[keyLower] === undefined) {
                config[keyLower] = process.env[envKey];
            }
        }
    }

    // Prefer a configured venv, active VIRTUAL_ENV, or repo-local .venv when
    // default_python_path was not explicitly customized.
    if (!hasExplicitEnvPython) {
        const configuredVenvPython = findVenvPython(config.default_python_venv_path);
        const activeVenvPython = findVenvPython(process.env.VIRTUAL_ENV);
        const localVenvPython = findVenvPython(path.join(rootDir, '.venv'));
        const isUnsetOrSystemDefault =
            !hasExplicitConfigFilePython || config.default_python_path === defaultConfig.default_python_path;

        if (configuredVenvPython && isUnsetOrSystemDefault) {
            config.default_python_path = configuredVenvPython;
        } else if (activeVenvPython && isUnsetOrSystemDefault) {
            config.default_python_path = activeVenvPython;
        } else if (localVenvPython && !hasExplicitConfigFilePython) {
            config.default_python_path = localVenvPython;
        }
    }

    return config;
}

const config = loadConfig();
config.loadConfig = loadConfig;
config.findVenvPython = findVenvPython;

module.exports = config;
