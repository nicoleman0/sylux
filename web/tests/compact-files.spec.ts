import { folderSortHeader } from './fixtures/folder-sort';
import { expect, test, type Page } from '@playwright/test';

const longNames = ['A', 'B'].map(suffix => `Annual-financial-report-${'shared-section-'.repeat(7)}${suffix}.pdf`);
async function workspace(page: Page, fileNames: readonly string[] = longNames) {
  const root = { id: 'root', parent_id: null, name: 'Files', kind: 'folder', etag: '"root:1"' };
  const entries = Array.from({ length: 20 }, (_, i) => ({ id: `file-${i}`, parent_id: 'root', name: i < fileNames.length ? fileNames[i] : `Project notes ${i}.txt`, kind: 'file', size: 2048, etag: `"file-${i}:1"` }));
  await page.route('**/*', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/instance') return route.fulfill({ json: { name: 'Sylux' } });
    if (path === '/setup') return route.fulfill({ json: { setupRequired: false, user: null } });
    if (path === '/auth/csrf') return route.fulfill({ json: { csrf_token: 'csrf' } });
    if (path === '/auth/local') return route.fulfill({ json: { account_id: 'owner', handle: 'owner', role: 'user', csrf_token: 'csrf' } });
    if (path === '/folders/root/path' || path === '/libraries') return route.fulfill({ json: { items: [root] } });
    if (path === '/entries/search') return route.fulfill({ json: { items: entries.map(entry => ({ entry, location: [root] })), has_more: false, next_cursor: null } });
    if (path === '/folders/root/children') return route.fulfill({ json: { items: entries, has_more: false, next_cursor: null } });
    return route.continue();
  });
  await page.goto('/#files/root');
  await page.getByLabel('Account name').fill('owner');
  await page.getByLabel('Password', { exact: true }).fill('password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.locator('.selectable-row')).toHaveCount(20);
  await page.mouse.move(0, 0);
}

for (const theme of ['light', 'dark'] as const) {
  test(`compact desktop workspace in ${theme}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: theme });
    await workspace(page);
    await expect(page.getByRole('group', { name: 'Selected items', exact: true })).toHaveCount(0);
    await expect(page.getByLabel('Search files and folders', { exact: true })).toBeInViewport();
    for (const column of ['Name', 'Modified', 'Size'] as const) await expect(folderSortHeader(page, column).getByRole('button')).toBeInViewport();
    for (const name of ['New folder', 'Upload files', 'Refresh folder']) await expect(page.getByRole('button', { name, exact: true })).toBeInViewport();
    const visible = await page.locator('.selectable-row').evaluateAll(rows => rows.filter(row => { const r = row.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }).length);
    expect(visible).toBeGreaterThanOrEqual(12);
    await testInfo.attach('visible-rows', { body: String(visible), contentType: 'text/plain' });
    await page.screenshot({ path: test.info().outputPath(`syl41-desktop-${theme}.png`) });
    const name = page.getByRole('button', { name: `Preview ${longNames[0]}`, exact: true });
    const row = page.getByRole('row', { name: longNames[0], exact: true });
    const restingBox = await row.boundingBox();
    await name.focus();
    await expect(name).toBeFocused();
    await expect(name).toHaveAttribute('title', longNames[0]);
    await expect(name.locator('.filename-extension')).toHaveText('.pdf');
    expect(await row.boundingBox()).toEqual(restingBox);
    const checkbox = page.getByRole('checkbox', { name: `Select ${longNames[0]}`, exact: true });
    await checkbox.focus();
    await page.keyboard.press('Space');
    await expect(page.getByRole('group', { name: 'Selected items', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Clear selection', exact: true }).click();
    await expect(checkbox).not.toBeChecked();
    await expect(checkbox).toBeFocused();
    expect(await row.boundingBox()).toEqual(restingBox);

    await page.setViewportSize({ width: 768, height: 900 });
    const stem = name.locator('.filename-base');
    const extension = name.locator('.filename-extension');
    await expect.poll(() => stem.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
    expect(await extension.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(name).toHaveAccessibleName(`Preview ${longNames[0]}`);
    await checkbox.focus();
    const clippedBox = await row.boundingBox();
    await page.keyboard.press('Tab');
    await expect(name).toBeFocused();
    await expect(page.locator('.filename-reveal')).toHaveText(longNames[0], { useInnerText: true });
    expect(await row.boundingBox()).toEqual(clippedBox);
  });

  test(`keyboard discovers the full name without moving Files or Search rows in ${theme}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1000, height: 470 });
    await page.emulateMedia({ colorScheme: theme });
    const names = [...longNames, `${'x'.repeat(240)}.csv`, `notes.${'extension'.repeat(20)}`];
    await workspace(page, names);
    const reveal = page.locator('.filename-reveal');
    for (const view of ['Files in current folder', 'Search matches']) {
      if (view === 'Search matches') await page.getByRole('searchbox', { name: 'Search files and folders' }).fill('report');
      const table = page.getByRole('table', { name: view });
      const rows = table.locator('.file-row');
      const boxes = () => rows.evaluateAll(items => items.map(item => item.getBoundingClientRect().toJSON()));
      for (const [index, filename] of names.entries()) {
        const row = table.getByRole('row', { name: filename, exact: true });
        const name = row.getByRole('button', { name: `Preview ${filename}`, exact: true });
        const checkbox = row.getByRole('checkbox');
        await checkbox.focus();
        await name.scrollIntoViewIfNeeded();
        if (index === 0) {
          await page.keyboard.press('Space');
          await expect(checkbox).toBeChecked();
        }
        const before = await boxes();
        await page.keyboard.press('Tab');
        await expect(name).toBeFocused();
        await expect(name).toHaveCSS('outline-style', 'solid');
        await expect(name).toHaveCSS('outline-width', '2px');
        await expect(reveal).toBeVisible();
        await expect(reveal).toHaveText(filename, { useInnerText: true });
        await expect(reveal).toHaveCSS('pointer-events', 'none');
        expect(await boxes()).toEqual(before);
        await expect(table.getByRole('row', { name: names[0], exact: true }).getByRole('checkbox')).toBeChecked();
        await expect.poll(() => reveal.evaluate(node => {
          const box = node.getBoundingClientRect();
          return box.left >= 7 && box.right <= innerWidth - 7 && box.top >= 7 && box.bottom <= innerHeight - 7 &&
            node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight;
        })).toBe(true);
        if (index === 0 || index === names.length - 1) {
          await page.screenshot({ path: testInfo.outputPath(`${view === 'Search matches' ? 'search' : 'files'}-${theme}-${index}.png`) });
        }
      }
      await page.keyboard.press('Escape');
      await expect(reveal).toHaveCount(0);
      await expect(table.getByRole('row', { name: names[0], exact: true }).getByRole('checkbox')).not.toBeChecked();
    }

    await page.setViewportSize({ width: 390, height: 844 });
    const row = page.getByRole('row', { name: names[3], exact: true });
    await row.getByRole('checkbox').focus();
    await page.keyboard.press('Tab');
    await expect(row.getByRole('button', { name: `Preview ${names[3]}`, exact: true })).toBeFocused();
    await expect(reveal).toHaveCount(0);
    await expect(row.locator('.filename')).toHaveText(names[3]);
    expect(await row.locator('.filename').evaluate(node => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });

  for (const [fixture, fileNames] of [['long', longNames], ['everyday', ['2026-11 Mortgage statement.pdf', 'Family holiday photos - Cornwall - selected originals.jpg']]] as const) {
  test(`full mobile ${fixture} filenames and touch targets in ${theme}`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: theme });
    const page = await context.newPage();
    await workspace(page, fileNames);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    for (const fullName of fileNames) {
      const row = page.getByRole('row', { name: fullName, exact: true });
      const label = row.locator('.filename');
      await expect(label).toHaveText(fullName);
      expect(await label.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1)).toBe(true);
      const metrics = await row.evaluate(el => {
        const name = el.querySelector('.filename')!;
        const icon = el.querySelector('.item-name svg')!;
        const options = el.querySelector('[data-slot="button"]')!;
        const checkbox = el.querySelector('.entry-selection')!;
        const metadata = el.querySelector('.mobile-file-size')!;
        const lineHeight = parseFloat(getComputedStyle(name).lineHeight);
        const firstLineCenter = name.getBoundingClientRect().top + lineHeight / 2;
        const center = (node: Element) => { const box = node.getBoundingClientRect(); return box.top + Math.min(box.height, 44) / 2; };
        return { lineHeight, iconOffset: Math.abs(center(icon) - firstLineCenter), optionsOffset: Math.abs(center(options) - firstLineCenter), checkboxOffset: Math.abs(center(checkbox) - firstLineCenter), metadataGap: metadata.getBoundingClientRect().top - name.getBoundingClientRect().bottom };
      });
      expect(metrics.lineHeight).toBeLessThanOrEqual(19);
      for (const offset of [metrics.iconOffset, metrics.optionsOffset, metrics.checkboxOffset]) expect(offset).toBeLessThanOrEqual(3);
      expect(metrics.metadataGap).toBeGreaterThanOrEqual(0);
      expect(metrics.metadataGap).toBeLessThanOrEqual(3);
      for (const target of [row.locator('.entry-selection'), row.locator('.item-name'), row.getByRole('button', { name: `Options for ${fullName}` })]) {
        const box = await target.boundingBox();
        expect(box?.width).toBeGreaterThanOrEqual(44);
        expect(box?.height).toBeGreaterThanOrEqual(44);
      }
    }
    await page.screenshot({ path: test.info().outputPath(`syl41-mobile-${fixture}-${theme}.png`) });
    await context.close();
  });
  }

  test(`200 percent layout reflows in ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: theme });
    await workspace(page);
    await page.setViewportSize({ width: 720, height: 450 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => document.documentElement.style.zoom = '2');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await folderSortHeader(page, 'Name').getByRole('button').focus();
    await expect(folderSortHeader(page, 'Name').getByRole('button')).toBeFocused();
    await page.screenshot({ path: test.info().outputPath(`syl41-zoom-${theme}.png`) });
  });
}
