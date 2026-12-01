import { expect, test } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { blankPdf } from './fixtures/pdf-fixtures';
import { PREVIEW_LIMIT } from '../src/lib/preview';

const folder = { id: 'venue', parent_id: null, name: 'Venue', kind: 'folder', etag: '"1"' };
const checklist = 'Check the side entrance.\nSet out the venue signs.';
const files = [
  { id: 'checklist', name: 'Venue checklist.txt', body: Buffer.from(checklist) },
  { id: 'archive', name: 'Floor plan.zip', body: Buffer.from('Synthetic archive bytes') },
  { id: 'pdf', name: 'Venue plan.pdf', body: blankPdf() },
  { id: 'invalid', name: 'Invalid.txt', body: Buffer.from([0xff]) },
  { id: 'oversize', name: 'Long notes.txt', body: Buffer.alloc(0), size: PREVIEW_LIMIT + 1 },
].map(file => ({ ...file, parent_id: folder.id, kind: 'file', size: file.size ?? file.body.length, etag: '"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"' }));
const archiveFolder = { ...folder, id: 'archive-folder', parent_id: folder.id, name: 'Archive' };
const archivedPlan = { ...files[1], id: 'archived-plan', parent_id: archiveFolder.id };
const scope = '/shared/grants/venue-grant';

for (const width of [1280, 390]) for (const theme of ['light', 'dark'] as const) {
  test(`received files at ${width}px in ${theme}`, async ({ page }) => {
    let revoked = false;
    let textReads = 0;
    await page.setViewportSize({ width, height: 800 });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    await page.route('**/*', route => {
      const { pathname, searchParams } = new URL(route.request().url());
      const identity = { account_id: 'recipient', handle: 'recipient', role: 'user', csrf_token: 'csrf' };
      if (pathname === '/instance') return route.fulfill({ json: { name: 'Sylux' } });
      if (pathname === '/auth/csrf') return route.fulfill({ json: { csrf_token: 'csrf' } });
      if (pathname === '/auth/local' || pathname === '/me') return route.fulfill({ json: identity });
      if (pathname === '/libraries') return route.fulfill({ json: { items: [] } });
      if (pathname === '/shared') return route.fulfill({ json: { items: [{ entry: folder, owner: 'venue-owner', grant_id: 'venue-grant', permission: 'read' }] } });
      if (pathname === `${scope}/folders/venue/path`) return route.fulfill({ json: { items: [folder], permission: 'read', permission_version: 1 } });
      if (pathname === `${scope}/folders/venue/children`) return route.fulfill({ json: { items: files, next_cursor: null } });
      if (pathname === `${scope}/search`) {
        const items = searchParams.get('q') === 'floor plan'
          ? [{ entry: files[1], location: [folder] }, { entry: archivedPlan, location: [folder, archiveFolder] }]
          : [{ entry: files[0], location: [folder] }];
        return route.fulfill({ json: { items, next_cursor: null } });
      }
      const file = [...files, archivedPlan].find(file => pathname === `${scope}/entries/${file.id}` || pathname === `${scope}/entries/${file.id}/content`);
      if (!file) return route.continue();
      if (!pathname.endsWith('/content')) return route.fulfill({ json: { entry: file, location: [folder] } });
      expect(route.request().method()).toBe('GET');
      if (file.id === 'checklist') {
        textReads++;
        if (revoked) return route.fulfill({ status: 404, json: { code: 'not_found' } });
      }
      return route.fulfill({ body: file.body, headers: {
        'content-type': 'application/octet-stream',
        'content-disposition': `attachment; filename="${file.name}"`,
        'cache-control': 'private, no-store',
        etag: file.etag,
      } });
    });

    await page.goto('/#shared');
    await page.getByLabel('Account name', { exact: true }).fill('recipient');
    await page.getByLabel('Password', { exact: true }).fill('password');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('link', { name: /^Venue Shared by/ }).click();
    const filename = page.getByRole('link', { name: 'Venue checklist.txt', exact: true });
    const screenshotDir = process.env.SYLUX_SHARED_PREVIEW_SCREENSHOTS;
    async function capture(scenario: string) {
      if (!screenshotDir) return;
      await mkdir(screenshotDir, { recursive: true });
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: join(screenshotDir, `${scenario}-${width}-${theme}.png`) });
    }
    await expect(filename).toBeVisible();
    await expect(page.getByRole('link', { name: 'Download Long notes.txt' })).toHaveAttribute('download', 'Long notes.txt');
    await expect(page.getByRole('group', { name: 'Shared file actions' })).toHaveCount(0);
    await capture('listing');
    if (width === 390) await filename.press('Enter');
    else await filename.click();

    const preview = page.getByRole('dialog', { name: 'Preview Venue checklist.txt' });
    await expect(preview.locator('pre')).toHaveText(checklist);
    await expect(preview.getByRole('button', { name: 'Edit' })).toHaveCount(0);
    await expect(preview.getByRole('textbox')).toHaveCount(0);
    await expect(preview.getByRole('button', { name: 'Close preview' })).toBeFocused();
    expect(textReads).toBe(1);
    await capture('filename-open');

    const textDownload = page.waitForEvent('download');
    await preview.getByRole('button', { name: 'Download file' }).press('Enter');
    const text = await textDownload;
    expect(text.suggestedFilename()).toBe('Venue checklist.txt');
    expect(new URL(text.url()).pathname).toBe(`${scope}/entries/checklist/content`);
    await page.keyboard.press('Escape');
    await expect(filename).toBeFocused();

    const archiveDownload = page.waitForEvent('download');
    await page.getByRole('link', { name: 'Download Floor plan.zip', exact: true }).press('Enter');
    expect((await archiveDownload).suggestedFilename()).toBe('Floor plan.zip');
    await expect(filename).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    await page.getByRole('link', { name: 'Invalid.txt' }).press('Enter');
    const invalid = page.getByRole('dialog', { name: 'Preview Invalid.txt' });
    await expect(invalid.getByText(/This file is not UTF-8 text/)).toBeVisible();
    await expect(invalid.getByRole('button', { name: 'Download file' })).toBeVisible();
    await invalid.getByRole('button', { name: 'Close preview' }).press('Enter');

    await page.getByRole('link', { name: 'Venue plan.pdf' }).press('Enter');
    const pdf = page.getByRole('dialog', { name: 'Preview Venue plan.pdf' });
    await expect(pdf.locator('canvas').first()).toBeVisible();
    const pdfDownload = page.waitForEvent('download');
    await pdf.getByRole('button', { name: 'Download file' }).press('Enter');
    expect((await pdfDownload).suggestedFilename()).toBe('Venue plan.pdf');
    await pdf.getByRole('button', { name: 'Close preview' }).press('Enter');

    await expect(filename).toBeVisible();
    const searchbox = page.getByRole('searchbox', { name: 'Search shared files' });
    const search = page.getByRole('button', { name: 'Search', exact: true });
    const results = page.getByRole('list', { name: 'Shared search results' });
    await searchbox.fill('floor plan');
    await expect(search).toBeEnabled();
    await search.press('Enter');
    await expect(results.getByRole('link', { name: 'Download Floor plan.zip in Venue', exact: true })).toBeVisible();
    const archivedHit = results.getByRole('link', { name: 'Download Floor plan.zip in Venue / Archive', exact: true });
    await expect(archivedHit).toBeVisible();
    const searchDownload = page.waitForEvent('download');
    await archivedHit.press('Enter');
    const archivedDownload = await searchDownload;
    expect(archivedDownload.suggestedFilename()).toBe('Floor plan.zip');
    expect(new URL(archivedDownload.url()).pathname).toBe(`${scope}/entries/archived-plan/content`);
    expect(await archivedDownload.failure()).toBeNull();
    await expect(archivedHit).toBeFocused();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    await searchbox.fill('checklist');
    await expect(search).toBeEnabled();
    await search.press('Enter');
    const result = results.getByRole('link', { name: /^Venue checklist.txt/ });
    await expect(result).toBeVisible();
    revoked = true;
    const nextRead = page.waitForResponse(response => new URL(response.url()).pathname === `${scope}/entries/checklist/content`);
    await result.press('Enter');
    expect((await nextRead).status()).toBe(404);
    await expect(preview.getByRole('alert')).toBeVisible();
    await expect(preview.locator('pre')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(result).toBeFocused();
  });
}
