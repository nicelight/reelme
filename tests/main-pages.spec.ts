import { test, expect } from './browser-fixture';

test.use({ capturePort: 0 });

for (const role of ['admin', 'operator'] as const) {
  test(`main pages show same-origin links for ${role}`, async ({ page, app }, testInfo) => {
    const path = role === 'admin' ? '/admin' : '/operator';
    await page.setViewportSize(role === 'admin' ? { width: 1440, height: 1000 } : { width: 360, height: 800 });
    await page.goto(app.origin + path);
    await page.getByLabel('Логин').fill(role);
    await page.getByLabel('Пароль', { exact: true }).fill(app.password);
    await page.getByRole('button', { name: 'Войти', exact: true }).click();

    const toggle = page.getByRole('button', { name: 'Основные страницы' });
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-current', 'page');
    const directory = page.getByRole('main');
    await expect(directory.getByRole('heading', { name: 'Основные страницы' })).toBeVisible();
    await expect(directory.getByText(/по персональному QR-коду.*email/)).toBeVisible();
    await expect(directory.getByText(/Съёмка с этой страницы не запускается/)).toBeVisible();
    const paths = ['/', '/operator', '/statuses', '/results', '/booth'];
    if (role === 'admin') paths.splice(4, 0, '/admin');
    const links = directory.getByRole('link');
    await expect(links).toHaveCount(paths.length);
    expect(await links.evaluateAll(elements => elements.map(element => element.getAttribute('href')))).toEqual(paths);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath('main-pages.png'), fullPage: true });

    if (role === 'operator') {
      await page.getByRole('button', { name: 'Архив', exact: true }).click();
      await expect(page.getByText('Пока нет прошедших мероприятий.')).toBeVisible();
      await toggle.click();
    }
    await directory.getByRole('link', { name: 'Сегодня и архив' }).click();
    await expect(page).toHaveURL(app.origin + '/operator');
    await toggle.click();
    await expect(directory.getByRole('link', { name: 'Админка', exact: true })).toHaveCount(role === 'admin' ? 1 : 0);
  });
}
