/** Runs one Photo child on loopback. Each caller owns a fresh temp directory.
 * The optional provider transport lives only in the test child. */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

export async function photoProcess(dataDir: string, mockProviders = false, smtpPort?: number) {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject).listen(0, '127.0.0.1', resolve);
  });
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => probe.close(err => err ? reject(err) : resolve()));
  const origin = 'http://127.0.0.1:' + port;
  const adminPassword = randomUUID();
  const operatorPassword = randomUUID();
  const env = {
    ...process.env, PHOTO_DATA_DIR: dataDir, PHOTO_ORIGIN: origin, PHOTO_HOST: '127.0.0.1',
    PHOTO_TEST_SMTP_PORT: smtpPort ? String(smtpPort) : '',
    PHOTO_SMTP_HOST: '', PHOTO_SMTP_PORT: '', PHOTO_SMTP_USER: '', PHOTO_SMTP_PASSWORD: '', PHOTO_SMTP_FROM: '',
    PHOTO_PORT: String(port), PHOTO_ADMIN_PASSWORD: adminPassword, PHOTO_OPERATOR_PASSWORD: operatorPassword, PHOTO_FAL_KEY: mockProviders ? 'local-fal-fixture' : '',
    PHOTO_GEMINI_API_KEY: mockProviders ? 'fixture-google' : '', PHOTO_OPENAI_API_KEY: mockProviders ? 'fixture-openai' : '',
    PHOTO_TURBOTEXT_API_KEY: mockProviders ? 'fixture-turbotext' : '',
  };
  const entry = (name: string) => fileURLToPath(new URL(name, import.meta.url));
  execFileSync(process.execPath, mockProviders
    ? ['--import', 'tsx', entry('../src/server/setup-cli.ts')]
    : [entry('../dist/server/setup-cli.js')], { env });

  let server: ChildProcess | undefined;
  async function stop() {
    if (!server || server.exitCode !== null || server.signalCode) return;
    const child = server;
    const stopped = once(child, 'exit');
    const timeout = setTimeout(() => child.kill('SIGKILL'), 2500);
    child.kill('SIGTERM');
    try { await stopped; } finally { clearTimeout(timeout); }
  }
  async function start() {
    server = spawn(process.execPath, mockProviders
      ? ['--import', 'tsx', entry('mock-muse-server.ts')]
      : [entry('../dist/server/main.js')], { env, stdio: ['ignore', 'ignore', 'inherit'] });
    try {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        if (server.exitCode !== null || server.signalCode) throw new Error('Photo завершился при запуске');
        if (await fetch(origin + '/photo/api/auth/session').then(r => r.ok, () => false)) return;
        await delay(50);
      }
      throw new Error('Не дождались Photo на тестовом порту');
    } catch (error) { await stop(); throw error; }
  }
  await start();
  return { origin, adminPassword, operatorPassword, start, stop };
}
