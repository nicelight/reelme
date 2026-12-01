# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: results-card-loading.spec.ts >> results stay put and mouse navigation stops at both ends
- Location: tests/results-card-loading.spec.ts:38:1

# Error details

```
Error: expect(received).toBe(expected) // Object.is equality

Expected: true
Received: false

Call Log:
- Timeout 15000ms exceeded while waiting on the predicate
```

# Test source

```ts
  1   | import { test, expect, type Page, type Route } from '@playwright/test';
  2   | import { spawn, type ChildProcess } from 'node:child_process';
  3   | import type { DisplaySession } from '../src/shared/display.js';
  4   | 
  5   | // Real Svelte/image decoding; only API and image responses are controlled.
  6   | const origin = 'http://127.0.0.1:4199';
  7   | const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=', 'base64');
  8   | const ready = (n: number): DisplaySession => ({ id: String(n), number: n, stage: 4, label: 'Видео ждёт скачивания',
  9   |   error: null, simulation: null, hideAt: null, readyAt: n,
  10  |   card: { photoUrl: `/card/${n}/frame`, frameUrl: `/card/${n}/frame`, qrUrl: `/card/${n}/qr`, videoUrl: `/card/${n}/video` } });
  11  | let server: ChildProcess;
  12  | test.beforeAll(async () => {
  13  |   server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', '4199', '--strictPort'], { stdio: 'ignore' });
  14  |   await expect.poll(async () => {
  15  |     if (server.exitCode !== null) throw new Error('Card fixture Vite exited');
  16  |     try { return (await fetch(origin)).ok; } catch { return false; }
> 17  |   }, { timeout: 15_000 }).toBe(true);
      |                           ^ Error: expect(received).toBe(expected) // Object.is equality
  18  | });
  19  | test.afterAll(async () => {
  20  |   if (server?.exitCode === null) {
  21  |     const stopped = new Promise<void>(resolve => server.once('exit', () => resolve()));
  22  |     server.kill('SIGTERM'); await stopped;
  23  |   }
  24  | });
  25  | async function projection(page: Page, sessions: () => DisplaySession[] = () => [ready(1), ready(2)], date = () => '2026-11-17') {
  26  |   const reports: unknown[] = [];
  27  |   await page.route('**/api/auth/session', route => route.fulfill({ json: { role: 'operator' } }));
  28  |   await page.route('**/api/display/today', route => route.fulfill({ json: {
  29  |     date: date(), serverNow: Date.now(), pageDurationSeconds: 10, sessions: sessions(), hiddenIds: [],
  30  |   } }));
  31  |   await page.route('**/api/display/*/load-failure', async route => {
  32  |     reports.push(route.request().postDataJSON()); await route.fulfill({ status: 503 });
  33  |   });
  34  |   return reports;
  35  | }
  36  | const fulfilImage = (route: Route) => route.fulfill({ contentType: 'image/png', body: pixel });
  37  | 
  38  | test('results stay put and mouse navigation stops at both ends', async ({ page }) => {
  39  |   await page.setViewportSize({ width: 1672, height: 941 });
  40  |   await page.clock.install();
  41  |   await projection(page, () => Array.from({ length: 20 }, (_, index) => ready(index + 1)));
  42  |   await page.route('**/card/**', fulfilImage);
  43  |   await page.goto(origin + '/results');
  44  |   const prev = page.getByRole('button', { name: 'Предыдущая страница результатов' });
  45  |   const next = page.getByRole('button', { name: 'Следующая страница результатов' });
  46  |   await expect(prev.getByAltText('ReelMe')).toBeVisible();
  47  |   const first = page.locator('.card[data-position="0"]');
  48  |   await expect(first).toHaveAttribute('data-session', '20');
  49  |   await expect(next).toHaveCount(0);
  50  |   const logo = prev.getByAltText('ReelMe');
  51  |   const initialLogoPosition = await logo.boundingBox();
  52  |   await page.clock.fastForward(65_000);
  53  |   await expect(first).toHaveAttribute('data-session', '20');
  54  |   await prev.click();
  55  |   await expect(first).toHaveAttribute('data-session', '18');
  56  |   await expect(next).toBeVisible();
  57  |   const screen = page.getByRole('region', { name: 'Экран результатов ReelMe' });
  58  |   const wideButton = (await next.boundingBox())!;
  59  |   expect(await logo.boundingBox()).toEqual(initialLogoPosition);
  60  |   expect(wideButton.x + wideButton.width).toBeLessThan(initialLogoPosition!.x);
  61  |   expect(wideButton.x).toBeGreaterThanOrEqual((await screen.boundingBox())!.x);
  62  |   await page.clock.runFor(750);
  63  |   await prev.press('Enter');
  64  |   await expect(first).toHaveAttribute('data-session', '9');
  65  |   await expect(prev).toBeDisabled();
  66  |   await page.setViewportSize({ width: 390, height: 844 });
  67  |   const compactButton = (await next.boundingBox())!;
  68  |   expect(compactButton.x + compactButton.width).toBeLessThan((await logo.boundingBox())!.x);
  69  |   expect(compactButton.x).toBeGreaterThanOrEqual((await screen.boundingBox())!.x);
  70  |   await next.click();
  71  |   await expect(first).toHaveAttribute('data-session', '18');
  72  |   await next.click();
  73  |   await expect(first).toHaveAttribute('data-session', '20');
  74  |   await expect(next).toHaveCount(0);
  75  | });
  76  | 
  77  | test('the large QR holds the current page for five seconds while the next egg queues', async ({ page }) => {
  78  |   await page.clock.install();
  79  |   let count = 9;
  80  |   await projection(page, () => Array.from({ length: count }, (_, index) => ready(index + 1)));
  81  |   await page.route('**/card/**', fulfilImage);
  82  |   await page.goto(origin + '/results');
  83  |   const ninth = page.locator('.card[data-session="9"]');
  84  |   await ninth.hover({ position: { x: 30, y: 30 } });
  85  |   await ninth.getByRole('button', { name: 'Большой QR' }).click();
  86  |   const dialog = page.getByRole('dialog', { name: /Большой QR.*009/ });
  87  |   await expect(dialog).toBeVisible();
  88  |   const image = dialog.getByRole('img');
  89  |   const initialSrc = await image.getAttribute('src');
  90  |   count = 10;
  91  |   await page.clock.fastForward(4_000);
  92  |   await expect(ninth).toHaveCount(1);
  93  |   await expect(image).toHaveAttribute('src', initialSrc!);
  94  |   await expect(page.locator('.egg-scene')).toHaveCount(0);
  95  |   await page.clock.fastForward(1_100);
  96  |   await expect(dialog).toHaveCount(0);
  97  |   await expect(page.locator('.card[data-position="0"]')).toHaveAttribute('data-session', '10');
  98  |   await expect(page.locator('.egg-scene')).toBeVisible();
  99  | });
  100 | 
  101 | test('a new page opens in the background and video playback returns to the same older page', async ({ page }) => {
  102 |   await page.emulateMedia({ reducedMotion: 'reduce' });
  103 |   let count = 18;
  104 |   await projection(page, () => Array.from({ length: count }, (_, index) => ready(index + 1)));
  105 |   await page.route('**/card/**', fulfilImage);
  106 |   await page.route('**/api/display/*/video-details', route => route.fulfill({ json: {
  107 |     number: 9, model: null, testVideo: true, costUsd: 0,
  108 |   } }));
  109 |   await page.goto(origin + '/operator');
  110 |   const first = page.locator('.card[data-position="0"]');
  111 |   await expect(first).toHaveAttribute('data-session', '18');
  112 |   await page.getByRole('button', { name: 'Предыдущая страница результатов' }).click();
  113 |   await expect(first).toHaveAttribute('data-session', '9');
  114 |   const selection = page.locator('footer[aria-label="Страница 1 из 3"]');
  115 |   count = 19;
  116 |   await expect(selection).toBeVisible();
  117 |   await expect(first).toHaveAttribute('data-session', '9');
```