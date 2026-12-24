const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function execute(command, cwd, env, streamOutput = false) {
  if (!Array.isArray(command) || command.length === 0 || command.some(part => typeof part !== 'string')) {
    throw new Error('routine failed');
  }
  const [program, ...args] = command;
  const result = spawnSync(program, args, { cwd, env, stdio: streamOutput ? 'inherit' : 'ignore' });
  if (result.error || result.status !== 0) throw new Error('routine failed');
}

function main() {
  const token = process.env.SOURCE_READ_TOKEN;
  const config = JSON.parse(process.env.TASK_CONFIG || '{}');
  if (!token || typeof config.repository !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(config.repository)) {
    throw new Error('routine failed');
  }
  if (!Array.isArray(config.commands) || !config.commands.length) throw new Error('routine failed');

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'routine-'));
  try {
    const auth = Buffer.from(`x-access-token:${token}`).toString('base64');
    const gitEnv = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${auth}`,
    };
    execute(['git', 'clone', '--depth', '1', '--branch', config.ref || 'main', `https://github.com/${config.repository}.git`, path.join(work, 'source')], work, gitEnv);

    const source = path.join(work, 'source');
    const env = Object.fromEntries(Object.entries(config.env || {}).filter(([, value]) => typeof value === 'string'));
    const taskEnv = { ...process.env, ...env };
    const isDomoTask = process.env.GITHUB_WORKFLOW === 'MR Domo CSV Export'
      || process.env.GITHUB_WORKFLOW_REF?.includes('/.github/workflows/mr-domo-csv-export.yml@') === true;
    if (isDomoTask) taskEnv.DOMO_VERBOSE_LOGS = 'true';
    delete taskEnv.SOURCE_READ_TOKEN;
    delete taskEnv.TASK_CONFIG;
    const setupEnv = { ...taskEnv };
    for (const key of Object.keys(env)) delete setupEnv[key];
    delete setupEnv.GOOGLE_REFRESH_TOKEN;
    if (typeof env.PLAYWRIGHT_BROWSERS_PATH === 'string') {
      setupEnv.PLAYWRIGHT_BROWSERS_PATH = env.PLAYWRIGHT_BROWSERS_PATH;
    }
    for (const command of config.commands) {
      const needsTaskSecrets = isDomoTask && Array.isArray(command) && command[0] === 'npm' && command[1] === 'start';
      execute(command, source, needsTaskSecrets ? taskEnv : setupEnv, isDomoTask);
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

try {
  main();
} catch {
  process.stderr.write('Routine failed.\n');
  process.exitCode = 1;
}
