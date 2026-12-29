// GitHub sets ACTIONS_RESULTS_URL and ACTIONS_RUNTIME_TOKEN only for JavaScript actions, so this one passes them on.
const { spawnSync } = require('node:child_process');
const { status, error } = spawnSync('bash', ['-c', process.env.INPUT_COMMAND], { stdio: 'inherit' });
if (error) throw error;
process.exitCode = status ?? 1;
