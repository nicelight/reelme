import { test, expect } from '@playwright/test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import jsQR from 'jsqr';
import { openDatabase } from '../src/server/db.js';
import { preparedSession } from './receive-fixture.js';
import { publishReady } from '../src/server/sessions/receive.js';

test('production results reserve the egg slot, preserve pages, and keep real QR delivery', async ({ page, request }) => {
  test.setTimeout(180_000);
  const root = await mkdtemp(join(tmpdir(), 'reelme-results-ui-'));
  const dataDir = join(root, 'data'); const origin = 'http://127.0.0.1:3197';
  const artifacts = process.env.REELME_BROWSER_ARTIFACTS ?? '.tasks/TASK-020-T2-FT-004-W17';
  await mkdir(dataDir); await mkdir(artifacts, { recursive: true });
  let now = Date.parse('2026-11-14T10:00:00Z');
  const control = () => writeFile(join(dataDir, 'display-control.json'), JSON.stringify({ now, fail: false }));
  await control();
  execFileSync(process.execPath, ['--import', 'tsx', 'src/server/setup.ts'], { env: { ...process.env, DATA_DIR: dataDir, ADMIN_PASSWORD: 'test-password', OPERATOR_PASSWORD: 'test-password' }, stdio: 'pipe' });
  const video = join(root, 'fixture.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=purple:s=480x320:d=1:r=10', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', video]);
  const bytes = await readFile(video); const seeds = [];
  for (let n = 1; n <= 11; n++) seeds.push(await preparedSession(dataDir, bytes, n));
  const db = openDatabase(dataDir);
  for (const seed of seeds) await publishReady(db, dataDir, seed.id, origin, () => now);
  db.prepare("UPDATE capture_sessions SET state='capturing'").run();
  const ready = (n: number) => {
    db.prepare("UPDATE capture_sessions SET state='ready' WHERE id=?").run(seeds[n - 1].id);
    db.prepare('UPDATE generation_jobs SET ready_at=? WHERE session_id=?').run(now + n, seeds[n - 1].id);
  };
  let child: ChildProcess | undefined;
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  try {
    child = spawn(process.execPath, ['--import', 'tsx', 'tests/display-browser-server.ts'], { env: { ...process.env, DATA_DIR: dataDir }, stdio: 'ignore' });
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) throw new Error('Fixture server exited');
      try { if ((await fetch(origin)).ok) break; } catch {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    expect((await request.get(origin + '/api/display/today')).status()).toBe(401);
    await page.setViewportSize({ width: 1672, height: 941 });
    await page.goto(origin + '/results');
    await page.getByLabel('Логин').fill('operator'); await page.getByLabel('Пароль', { exact: true }).fill('test-password');
    await page.getByRole('button', { name: 'Войти', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Экран результатов ReelMe' })).toBeVisible();
    await expect(page.locator('.app-header, .surface-nav, .lab')).toHaveCount(0);
    await expect(page.locator('.card')).toHaveCount(0);
    ready(1);
    const firstSlot = page.locator('.card[data-position="0"]');
    const grid = page.locator('.grid');
    await expect(firstSlot).toHaveAttribute('data-session', '1', { timeout: 8000 });
    await expect(firstSlot.locator('.egg-scene')).toBeVisible();
    await expect.poll(() => firstSlot.locator('.portrait, .qr').evaluateAll(nodes => nodes.every(node => (node as HTMLImageElement).complete && (node as HTMLImageElement).naturalWidth > 0))).toBe(true);
    await expect(grid).toHaveAttribute('data-phase', 'result', { timeout: 8000 });
    await expect(firstSlot).toHaveAttribute('data-session', '1');
    ready(2);
    await expect(firstSlot).toHaveAttribute('data-session', '2', { timeout: 8000 });
    await expect(firstSlot.locator('.egg-scene')).toBeVisible();
    await expect(page.locator('.card[data-position="1"]')).toHaveAttribute('data-session', '1');
    await expect(grid).toHaveAttribute('data-phase', 'result', { timeout: 8000 });
    await expect(firstSlot).toHaveAttribute('data-session', '2');
    for (let n = 3; n <= 9; n++) ready(n);
    await expect(firstSlot).toHaveAttribute('data-session', '9', { timeout: 25_000 });
    await expect(grid).toHaveAttribute('data-phase', 'result', { timeout: 8000 });
    const ids = () => page.locator('.card').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-session')));
    const fullPage = ['9','8','7','6','5','4','3','2','1'];
    expect(await ids()).toEqual(fullPage);
    await expect(page.locator('.card .stage-bar')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Убрать с экрана' })).toHaveCount(0);
    const first = page.locator('.card[data-session="1"]');
    const qrPng = await sharp(await first.locator('.qr').screenshot()).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const decoded = jsQR(new Uint8ClampedArray(qrPng.data), qrPng.info.width, qrPng.info.height)?.data;
    const delivery = db.prepare('SELECT receive_token,opened_at FROM session_delivery WHERE session_id=?').get(seeds[0].id) as {receive_token: string; opened_at: number | null};
    expect(decoded).toBe(`${origin}/receive/${delivery.receive_token}`); expect(delivery.opened_at).toBeNull();
    await page.screenshot({ path: join(artifacts, 'production-results-A.png') });
    ready(10);
    await expect(firstSlot).toHaveAttribute('data-session', '10', { timeout: 8000 });
    await expect(firstSlot.locator('.egg-scene')).toBeVisible();
    await expect(grid).toHaveAttribute('data-phase', 'result', { timeout: 8000 });
    expect(await ids()).toEqual(['10']);
    await page.getByRole('button', { name: 'Предыдущая страница результатов' }).click();
    await expect(firstSlot).toHaveAttribute('data-session', '9');
    expect(await ids()).toEqual(fullPage);
    // Polling keeps the selected snapshot while the fresh page gets a result.
    db.prepare('UPDATE session_delivery SET email_confirmed_at=? WHERE session_id=?').run(now - 180001, seeds[0].id);
    ready(11);
    await page.waitForTimeout(3_000);
    expect(await ids()).toEqual(fullPage);
    const next = page.getByRole('button', { name: 'Следующая страница результатов' });
    await next.click();
    await expect(firstSlot).toHaveAttribute('data-session', '11');
    await expect(grid).toHaveAttribute('data-phase', 'result', { timeout: 8000 });
    expect(await ids()).toEqual(['11', '10']);
    await page.getByRole('button', { name: 'Предыдущая страница результатов' }).click();
    await expect(page.locator('.card')).toHaveCount(8);
    expect(await ids()).toEqual(fullPage.slice(0, -1));
    expect((await request.get(decoded!)).status()).toBe(200);
    // A reload must decode the existing gallery again without downloading its images.
    const network = await page.context().newCDPSession(page);
    await network.send('Network.enable');
    const images = new Set<string>();
    const statuses = new Map<string, number>();
    network.on('Network.requestWillBeSent', ({ requestId, request: resource }) => {
      if (/\/api\/display\/[^/]+\/(cover|qr)$/.test(resource.url)) images.add(requestId);
    });
    network.on('Network.responseReceivedExtraInfo', ({ requestId, statusCode }) => statuses.set(requestId, statusCode));
    await page.reload();
    await expect(page.locator('.card')).toHaveCount(8, { timeout: 12_000 });
    expect(await ids()).toEqual(fullPage.slice(0, -1));
    expect(images.size).toBeGreaterThanOrEqual(18);
    for (const id of images) {
      // Memory-cache hits need no HTTP response. Revalidation returns headers only.
      if (statuses.has(id)) expect(statuses.get(id)).toBe(304);
    }
    await network.detach();
    expect(errors).toEqual([]);
  } finally {
    if (child && child.exitCode === null) { const exited = new Promise<void>(resolve => child!.once('exit', resolve)); child.kill('SIGTERM'); await exited; }
    db.close(); await rm(root, { recursive: true, force: true });
  }
});
