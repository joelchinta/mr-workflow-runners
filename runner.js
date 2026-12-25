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
    if (isDomoTask) {
      let clients;
      try {
        clients = JSON.parse(process.env.GOOGLE_CLIENTS_JSON || '[]');
      } catch {
        process.stderr.write('[Domo] Shared Google OAuth configuration is invalid.\n');
        throw new Error('routine failed');
      }
      const repository = process.env.GITHUB_REPOSITORY || 'joelchinta/mr-workflow-runners';
      const allClients = Array.isArray(clients) ? clients.filter(client => client && typeof client === 'object') : [];
      const dedupeEquivalentClients = matches => matches.filter((client, index) => matches.findIndex(other =>
        other.client_id === client.client_id
        && other.client_secret === client.client_secret
        && other.refresh_token === client.refresh_token
      ) === index);
      const candidates = dedupeEquivalentClients(allClients.filter(client =>
        client.refresh_secret_name === 'DOMO_GOOGLE_REFRESH_TOKEN'
      ));
      const activeTokenMatches = dedupeEquivalentClients(allClients.filter(client =>
        typeof process.env.GOOGLE_REFRESH_TOKEN === 'string'
        && client.refresh_token === process.env.GOOGLE_REFRESH_TOKEN
      ));
      const normalizeRepository = value => typeof value === 'string'
        ? value.replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').toLowerCase()
        : '';
      const repositoryMatches = dedupeEquivalentClients(candidates.filter(client =>
        normalizeRepository(client.target_repository) === normalizeRepository(repository)
      ));
      const configuredClientMatches = typeof env.GOOGLE_CLIENT_ID === 'string'
        ? dedupeEquivalentClients(allClients.filter(client => client.client_id === env.GOOGLE_CLIENT_ID))
        : [];
      const matchingClients = activeTokenMatches.length === 1 ? activeTokenMatches
        : configuredClientMatches.length === 1 ? configuredClientMatches
        : repositoryMatches.length === 1 ? repositoryMatches
          : candidates.length === 1 ? candidates
            : [];
      if (matchingClients.length !== 1) {
        process.stderr.write(`[Domo] OAuth mapping counts: entries=${allClients.length}; active-token=${activeTokenMatches.length}; configured-client=${configuredClientMatches.length}; secret-name=${candidates.length}; runner-target=${repositoryMatches.length}.\n`);
        process.stderr.write('[Domo] Could not find one matching Token Dealer OAuth client.\n');
        throw new Error('routine failed');
      }
      const client = matchingClients[0];
      if (![client.client_id, client.client_secret, client.refresh_token].every(value => typeof value === 'string' && value.length > 0)) {
        process.stderr.write('[Domo] Matching Token Dealer OAuth client is missing required fields.\n');
        throw new Error('routine failed');
      }
      taskEnv.GOOGLE_CLIENT_ID = client.client_id;
      taskEnv.GOOGLE_CLIENT_SECRET = client.client_secret;
      taskEnv.GOOGLE_REFRESH_TOKEN = process.env.GOOGLE_REFRESH_TOKEN || client.refresh_token;
      taskEnv.DOMO_VERBOSE_LOGS = 'true';
      delete taskEnv.GOOGLE_CLIENTS_JSON;

      const missingEmailSettings = ['EMAIL_USER', 'EMAIL_TO'].filter(key =>
        typeof taskEnv[key] !== 'string' || taskEnv[key].trim().length === 0
      );
      const hasSmtpCredentials = ['EMAIL_HOST', 'EMAIL_PORT', 'EMAIL_PASS'].every(key =>
        typeof taskEnv[key] === 'string' && taskEnv[key].trim().length > 0
      );
      const hasGoogleMailCredentials = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN'].every(key =>
        typeof taskEnv[key] === 'string' && taskEnv[key].trim().length > 0
      );
      if (missingEmailSettings.length || (!hasSmtpCredentials && !hasGoogleMailCredentials)) {
        const missing = [...missingEmailSettings];
        if (!hasSmtpCredentials && !hasGoogleMailCredentials) missing.push('email transport credentials');
        process.stderr.write(`[Domo] Email configuration is incomplete: ${missing.join(', ')}.\n`);
        throw new Error('routine failed');
      }
      process.stderr.write('[Domo] Email configuration is ready.\n');
    }
    delete taskEnv.SOURCE_READ_TOKEN;
    delete taskEnv.TASK_CONFIG;
    const setupEnv = { ...taskEnv };
    for (const key of Object.keys(env)) delete setupEnv[key];
    delete setupEnv.GOOGLE_REFRESH_TOKEN;
    delete setupEnv.GOOGLE_CLIENTS_JSON;
    if (typeof env.PLAYWRIGHT_BROWSERS_PATH === 'string') {
      setupEnv.PLAYWRIGHT_BROWSERS_PATH = env.PLAYWRIGHT_BROWSERS_PATH;
    }
    const commands = config.commands;
    const hasConfiguredChromiumInstall = isDomoTask && commands.some(command =>
      Array.isArray(command) && command[0] === 'npx' && command[1] === 'playwright'
      && command[2] === 'install' && command.includes('chromium')
    );
    for (const command of commands) {
      const needsTaskSecrets = isDomoTask && Array.isArray(command) && command[0] === 'npm' && command[1] === 'start';
      const commandToRun = needsTaskSecrets && process.platform === 'linux'
        ? ['xvfb-run', '-a', ...command]
        : command;
      const platformCommand = isDomoTask && process.platform === 'darwin'
        && Array.isArray(command) && command[0] === 'npx' && command[1] === 'playwright'
        && command[2] === 'install'
        ? command.filter(part => part !== '--with-deps')
        : commandToRun;
      execute(platformCommand, source, needsTaskSecrets ? taskEnv : setupEnv, isDomoTask);
      if (isDomoTask && needsTaskSecrets) {
        process.stderr.write('[Domo] Export and email completed successfully.\n');
      }
      const installsNodeDependencies = Array.isArray(command) && command[0] === 'npm'
        && (command[1] === 'install' || command[1] === 'ci');
      if (isDomoTask && installsNodeDependencies && !hasConfiguredChromiumInstall) {
        const installCommand = process.platform === 'darwin'
          ? ['npx', 'playwright', 'install', 'chromium']
          : ['npx', 'playwright', 'install', '--with-deps', 'chromium'];
        execute(installCommand, source, setupEnv, true);
      }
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
