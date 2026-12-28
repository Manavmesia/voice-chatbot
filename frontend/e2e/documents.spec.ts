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
