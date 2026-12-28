import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { FakeApp } from './fakes';

const guide = { filename: 'guide #1.pdf', size_bytes: 1048576, chunks_count: 0, status: 'not_indexed' };

test('lists documents and flags ones that are not indexed', async ({ page }) => {
  await new FakeApp(page).open([guide]);
  await expect(page.getByText('guide #1.pdf')).toBeVisible();
  await expect(page.getByText('Not indexed')).toBeVisible();
});

test('reports files the server rejected', async ({ page }) => {
  const app = new FakeApp(page);
  await app.open();
  await page.route('**/api/pdfs/upload', (route) =>
    route.fulfill({ json: { failed: [{ filename: 'bad.pdf', error: 'No text extracted from PDF.' }] } }),
  );
  await page.locator('input[type=file]').setInputFiles({
    name: 'bad.pdf', mimeType: 'application/pdf', buffer: Buffer.from('x'),
  });
  await expect.poll(() => app.dialogs.join()).toContain('bad.pdf: No text extracted from PDF.');
});

test('refuses non-PDF files without uploading them', async ({ page }) => {
  const app = new FakeApp(page);
  await app.open();
  await page.locator('input[type=file]').setInputFiles({
    name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('x'),
  });
  await expect.poll(() => app.dialogs).toEqual(['Please upload PDF documents only.']);
});

test('deletes a document using an encoded filename', async ({ page }) => {
  const app = new FakeApp(page);
  await app.open([guide]);
  const deleted: string[] = [];
  await page.route('**/api/pdfs/delete/**', (route) => {
    deleted.push(new URL(route.request().url()).pathname);
    return route.fulfill({ json: {} });
  });
  await page.getByTitle('Delete document').click();
  await expect.poll(() => deleted).toEqual(['/api/pdfs/delete/guide%20%231.pdf']);
});

test('the upload control can be reached from the keyboard', async ({ page }) => {
  await new FakeApp(page).open();
  const input = page.getByLabel('Upload PDF documents');
  await input.focus();
  await expect(input).toBeFocused();
});

test('the debug log only appears when asked for', async ({ page }) => {
  await new FakeApp(page).open();
  await expect(page.getByText('STT / TTS DEBUG LOG')).toHaveCount(0);
  await page.goto('/?debug');
  await expect(page.getByText('STT / TTS DEBUG LOG')).toBeVisible();
});

test('every reply language can be chosen for voice input', async ({ page }) => {
  await new FakeApp(page).open();
  await expect(page.getByLabel('Speech recognition language').locator('option')).toHaveCount(36);
});

test('pages carry security headers', async ({ page }) => {
  const response = await page.request.get('/');
  expect(response.headers()['x-frame-options']).toBe('DENY');
  expect(response.headers()['x-content-type-options']).toBe('nosniff');
  expect(response.headers()['x-powered-by']).toBeUndefined();
});

for (const [size, width, height] of [['desktop', 1440, 900], ['phone', 390, 844]] as const) {
  test(`no accessibility violations or sideways scrolling on a ${size}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const app = new FakeApp(page);
    await app.open([guide]);
    await app.start();
    const id = await app.ask('hello');
    app.text('**Answer** with `code`.\n\n- one\n\n```js\nrun()\n```', id);
    app.complete(id);
    await expect(page.getByText('run()')).toBeVisible();
    const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(', ')}`)).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  });
}

test('the app runs without breaking its content security policy', async ({ page }) => {
  const blocked: string[] = [];
  page.on('console', (m) => m.text().includes('Content Security Policy') && blocked.push(m.text()));
  const app = new FakeApp(page);
  await app.open();
  await app.start();
  const id = await app.ask('hello');
  app.audio(0.2, id);
  app.complete(id);
  await expect(page.getByText('Listening...')).toBeVisible();
  expect(blocked).toEqual([]);
});
