const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let currentStage = 'configuration';

function execute(command, cwd, env, stage) {
  if (!Array.isArray(command) || command.length === 0 || command.some(part => typeof part !== 'string')) {
    throw new Error('invalid command');
  }
  const [program, ...args] = command;
  const result = spawnSync(program, args, { cwd, env, stdio: 'ignore' });
  if (result.error || result.status !== 0) {
    const code = result.error?.code || result.status || 'unknown';
    throw new Error(`${stage} failed (${code})`);
  }
}

function main() {
  const token = process.env.SOURCE_READ_TOKEN;
  const config = JSON.parse(process.env.TASK_CONFIG || '{}');
  if (!token || typeof config.repository !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(config.repository)) {
    throw new Error('invalid configuration');
  }
  if (!Array.isArray(config.commands) || !config.commands.length) throw new Error('invalid configuration');

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'routine-'));
  try {
    currentStage = 'source checkout';
    const auth = Buffer.from(`x-access-token:${token}`).toString('base64');
    const gitEnv = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${auth}`,
    };
    execute(['git', 'clone', '--depth', '1', '--branch', config.ref || 'main', `https://github.com/${config.repository}.git`, path.join(work, 'source')], work, gitEnv, currentStage);

    const source = path.join(work, 'source');
    const env = Object.fromEntries(Object.entries(config.env || {}).filter(([, value]) => typeof value === 'string'));
    const taskEnv = { ...process.env, ...env };
    delete taskEnv.SOURCE_READ_TOKEN;
    delete taskEnv.TASK_CONFIG;
    if (config.repository.toLowerCase() === 'joelchinta/emailcsvntn') {
      taskEnv.QUIET_MODE = 'true';
    }

    const setupEnv = { ...taskEnv };
    for (const key of Object.keys(env)) delete setupEnv[key];
    if (typeof env.PLAYWRIGHT_BROWSERS_PATH === 'string') {
      setupEnv.PLAYWRIGHT_BROWSERS_PATH = env.PLAYWRIGHT_BROWSERS_PATH;
    }

    for (let index = 0; index < config.commands.length; index += 1) {
      const isTaskCommand = index === config.commands.length - 1;
      currentStage = isTaskCommand ? 'task execution' : `setup step ${index + 1}`;
      execute(config.commands[index], source, isTaskCommand ? taskEnv : setupEnv, currentStage);
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

try {
  main();
} catch {
  process.stderr.write(`Routine failed during ${currentStage}.\n`);
  process.exitCode = 1;
}
