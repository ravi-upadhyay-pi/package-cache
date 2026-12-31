// GitHub sets ACTIONS_RESULTS_URL and ACTIONS_RUNTIME_TOKEN only for JavaScript actions, so this one passes them on.
const { spawnSync } = require('node:child_process');
const args = JSON.parse(process.env.INPUT_ARGS);
const { status, error } = spawnSync(process.execPath, args, { stdio: 'inherit' });
if (error) throw error;
process.exitCode = status ?? 1;
