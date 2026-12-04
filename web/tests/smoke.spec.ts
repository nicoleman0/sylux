import { chooseFolderSort, folderSortHeader } from './fixtures/folder-sort';
import { Buffer } from 'node:buffer';
import { mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { expect, test, type Request } from '@playwright/test';
import { MockTransport } from '../src/lib/mock-transport';

async function installBackend(page: import('@playwright/test').Page, extraRows = 0, libraryName = 'Files'): Promise<void> {
  const root = { id: 'root-1', parent_id: null, name: libraryName, kind: 'folder', generation: 1, etag: 'root-1:1' };
  const entries: Array<Record<string, unknown>> = [
    { id: 'file-1', parent_id: 'root-1', name: 'Welcome.txt', kind: 'file', size: 13, generation: 1, etag: '"g1"' },
  ];
  for (let index = 1; index <= extraRows; index++) {
    entries.push({ id: `fixture-${index}`, parent_id: root.id, name: `Archive ${index}.txt`, kind: 'file', size: 1024 * index, generation: 1, etag: '"g1"' });
  }
  const deleted: Array<Record<string, unknown>> = [];
  let uploadedName = '';
  let uploadedCommitted = false;
  let instanceName = 'Sylux';
  const accounts = [{ account_id: 'account-1', handle: 'owner', role: 'administrator', enabled: true }];
  await page.route('**/*', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    const json = (value: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
    if (path === '/instance/appearance') return json({ accentColor: null, loginBackgroundColor: null, logoUrl: null, loginImageUrl: null });
    if (path === '/instance') {
      if (method === 'PATCH') instanceName = (request.postDataJSON() as { name: string }).name.trim();
      return json({ name: instanceName });
    }
    if (path === '/libraries' && method === 'GET') return json({ items: [root] });
    if (path === '/shared') return json({ items: [] });
    if (path === '/share-links' && method === 'GET') return json([]);
    if (path === '/auth/csrf') return json({ csrf_token: 'test-csrf' });
    if (path === '/auth/local') return json({ account_id: 'account-1', handle: 'owner', role: 'administrator', csrf_token: 'session-csrf' });
    if (path === '/setup/admin') return json({ code: 'setup_complete' }, 201);
    if (path === '/auth/logout') return route.fulfill({ status: 204 });
    if (path === '/accounts' && method === 'GET') return json(accounts);
    if (path === '/accounts' && method === 'POST') {
      const body = request.postDataJSON() as { handle: string };
      accounts.push({ account_id: 'account-2', handle: body.handle, role: 'user', enabled: true });
      return route.fulfill({ status: 204 });
    }
    if (path.startsWith('/accounts/') && method === 'POST') {
      const account = accounts.find((item) => item.account_id === path.split('/')[2]);
      if (!account) return route.fulfill({ status: 404 });
      if (account.account_id === 'account-1') return route.fulfill({ status: 409 });
      if (path.endsWith('/role')) {
        const { role } = request.postDataJSON() as { role: string };
        if (!['user', 'administrator'].includes(role)) return route.fulfill({ status: 400 });
        if (!account.enabled || account.role === role) return route.fulfill({ status: 409 });
        account.role = role;
      } else if (path.endsWith('/enable')) {
        if (account.enabled) return route.fulfill({ status: 409 });
        account.enabled = true;
      } else if (path.endsWith('/disable')) {
        if (!account.enabled) return route.fulfill({ status: 409 });
        account.enabled = false;
      } else if (!path.endsWith('/reset') || !account.enabled || account.role !== 'user') return route.fulfill({ status: 404 });
      return route.fulfill({ status: 204 });
    }
    if (path === '/me') return json({ account_id: 'account-1', handle: 'owner', role: 'administrator' });
    if (path === '/me/password' && method === 'POST') return route.fulfill({ status: 204 });

    if (path === `/folders/${root.id}/path`) return json({ items: [root] });
    if (path === '/folders/root-1/children' && method === 'POST') {
      const body = request.postDataJSON() as { name: string };
      const folder = { id: 'folder-1', parent_id: root.id, name: body.name, kind: 'folder', generation: 1, etag: '"g1"' };
      entries.push(folder);
      return json(folder, 201);
    }
    if (path === '/folders/root-1/children') return json({ items: entries, next_cursor: null, has_more: false });
    if (path === '/trash' && method === 'GET') return json({ items: deleted.map((entry) => ({ ...entry, library_name: 'Files', original_path: [] })), next_cursor: null, has_more: false });
    if (path.startsWith('/entries/') && method === 'DELETE') {
      const entry = entries.find((item) => item.id === path.split('/')[2]);
      if (entry) { entries.splice(entries.indexOf(entry), 1); deleted.push(entry); }
      return route.fulfill({ status: 204 });
    }
    if (path.startsWith('/trash/') && method === 'POST') {
      const entry = deleted.find((item) => item.id === path.split('/')[2]);
      if (entry) { deleted.splice(deleted.indexOf(entry), 1); entries.push(entry); }
      return route.fulfill({ status: 204 });
    }
    if (path.startsWith('/entries/') && method === 'PATCH') {
      const entry = entries.find((item) => item.id === path.split('/')[2]);
      if (entry) entry.name = (request.postDataJSON() as { name: string }).name;
      return json(entry ?? {});
    }
    if (path === '/mutation-tickets') {
      uploadedName = (request.postDataJSON() as { name: string }).name; uploadedCommitted = false;
      return json({ mutation_id: 'upload-1', ticket: 'test-ticket', expires_at: 1893456000, max_chunk_length: 8 * 1024 * 1024 }, 201);
    }
    if (path === '/uploads') return json({ upload_id: 'upload-1', status: 'admitted' }, 201);
    if (path === '/uploads/upload-1') return json({ state: uploadedCommitted ? 'committed' : 'admitted', status: uploadedCommitted ? 'committed' : 'admitted', bytes_received: 0, writer_active: false });
    if (path === '/uploads/upload-1/content') { const bytes = request.postDataBuffer()!; return json({ upload_id: 'upload-1', mutation_id: 'upload-1', status: 'staged', length: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), published: false }); }
    if (path === '/uploads/upload-1/commit') {
      uploadedCommitted = true;
      const admission = entries.find((item) => item.id === 'upload-1');
      if (admission) entries.splice(entries.indexOf(admission), 1);
      entries.push({ id: 'upload-1', parent_id: 'root-1', name: uploadedName, kind: 'file', size: 12, generation: 1, etag: '"g1"' });
      return json({ status: 'committed' });
    }
    if (path === '/entries/file-1/content') return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: 'hello download' });
    if (path.startsWith('/uploads/') && method === 'DELETE') return route.fulfill({ status: 204 });
    return route.continue();
  });
}

async function signOut(page: import('@playwright/test').Page, behindDialog = false): Promise<void> {
  const action = page.getByRole('button', { name: 'Log out', exact: true });
  if (behindDialog) await action.evaluate((button: HTMLButtonElement) => button.click());
  else await action.click();
}

async function login(page: import('@playwright/test').Page, extraRows = 0, libraryName = 'Files'): Promise<void> {
  await installBackend(page, extraRows, libraryName);
  await page.goto('/#files/root-1');
  await page.getByLabel('Account name').fill('owner');
  await page.getByLabel('Password').fill('mock-password');
  await page.getByRole('button', { name: /sign in/i }).last().click();
  await expect(page.getByRole('heading', { level: 1, name: libraryName })).toBeVisible();
  await expect(page.locator('.file-row').filter({ hasText: 'Welcome.txt' })).toBeVisible();
}

test('setup is explicit and returns to login rather than creating a session', async ({ page }) => {
  await installBackend(page);
  await page.goto('/#files/root-1');
  await page.getByRole('button', { name: 'First-time setup' }).click();
  await page.getByLabel('One-use setup authorization').fill('mock-one-use-authorization');
  await page.getByLabel('Account name').fill('owner');
  await page.getByLabel('Password').fill('mock-password-long');
  await page.getByRole('button', { name: 'Create administrator' }).click();
  await expect(page.getByRole('status')).toContainText('Setup complete');
  await expect(page.getByLabel('Password')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Sign in to Sylux' })).toBeVisible();
  await expect(page.locator('footer')).toHaveCount(0);
});

test('login, folder create/rename, and upload work with mocked API', async ({ page }) => {
  await login(page);
  await expect(page.getByText('Welcome.txt')).toBeVisible();
  await page.getByRole('button', { name: 'New folder', exact: true }).click();
  await page.getByLabel('Folder name', { exact: true }).fill('Research');
  await page.getByRole('button', { name: 'Create folder' }).click();
  await expect(page.locator('.file-row').filter({ hasText: 'Research' })).toBeVisible();
  await page.getByRole('button', { name: 'Options for Welcome.txt', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  await page.getByLabel('New name').fill('Notes');
  await page.getByRole('button', { name: 'Save name' }).click();
  await expect(page.getByText('Notes')).toBeVisible();

  await page.locator('#upload-file').setInputFiles({ name: 'fixture.txt', mimeType: 'text/plain', buffer: Buffer.from('mock fixture') });
  await expect(page.locator('.file-row').filter({ hasText: 'fixture.txt' })).toBeVisible({ timeout: 8000 });
  await expect(page.getByRole('region', { name: 'Upload results', exact: true }).getByRole('status')).toHaveText('Uploaded to Files');
  await expect(page.locator('.upload-status')).toHaveCount(0);
  await expect(page.locator('.upload-batch-status')).toHaveCount(0);
  await expect(page.locator('.workspace-notice')).toHaveCount(0);
  await page.getByRole('button', { name: 'Options for Notes', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Download', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await signOut(page);
  await expect(page.getByRole('heading', { name: 'Sign in to Sylux' })).toBeVisible();
});

async function expectStatusToFit(status: import('@playwright/test').Locator): Promise<void> {
  await expect(status).toBeInViewport({ ratio: 1 });
  await expect.poll(() => status.evaluate(node => {
    const text = node.querySelector('span')!;
    const message = text.getBoundingClientRect();
    const box = node.getBoundingClientRect();
    return node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight &&
      message.width > 0 && message.height > 0 && message.right <= box.right &&
      message.top >= box.top && message.bottom <= box.bottom;
  })).toBe(true);
}

const longLibraries = {
  // Valid names up to the 255-byte product limit, with and without break opportunities.
  unbroken: { name: 'StudioNorthProductionEditorialReviewSupplierHandoverFinalDelivery2026Q4ArchiveReference', ordinary: true },
  spaced: { name: 'Studio North production files for editorial review, supplier handover and final delivery', ordinary: true },
  longSpaced: { name: 'Studio North production files for editorial review, supplier handover and final delivery and region-wide quarterly inventory approvals', ordinary: false },
  lowercaseLimit: { name: `Limit${'x'.repeat(250)}`, ordinary: false },
  wideLimit: { name: 'WWMM'.repeat(63) + 'WMW', ordinary: false },
};
const longViewports = [
  ...[320, 390, 481, 500, 620, 621, 800, 1280].map(width => ({ width, height: 760 })),
  { width: 320, height: 240 }, { width: 320, height: 320 }, { width: 481, height: 320 },
];

for (const [label, { name: library, ordinary }] of Object.entries(longLibraries)) {
  for (const { width, height } of longViewports) {
    for (const touch of width <= 620 ? [true, false] : [false]) {
      test.describe(`long upload result keeps rows still and controls reachable: ${label} library at ${width}x${height} ${touch ? 'touch' : 'mouse'}`, () => {
        test.use({ viewport: { width, height }, hasTouch: touch });
        test('upload result', async ({ page, browserName }) => {
          test.skip(touch && browserName !== 'chromium', 'Only Chromium reports a coarse pointer for emulated touch.');
          await login(page, 24, library);
          const live = page.locator('#file-action-status');
          const rowCheck = '.file-row .entry-selection';
          const logouts: string[] = [];
          page.on('request', request => { if (new URL(request.url()).pathname === '/auth/logout') logouts.push(request.url()); });
          const probe = () => page.evaluate((selector) => ({
            header: document.querySelector('.workspace-header')!.getBoundingClientRect().height,
            check: document.querySelector(selector)!.getBoundingClientRect().top + scrollY,
            overflow: document.documentElement.scrollWidth - innerWidth,
          }), rowCheck);
          // Every visible control must be the element a real pointer would reach at its center.
          const unreachable = () => page.evaluate(() => {
            const headerBottom = document.querySelector('.workspace-header')!.getBoundingClientRect().bottom;
            const blocked: string[] = [];
            for (const control of document.querySelectorAll<HTMLElement>('button, a[href], input, select, summary')) {
              const rect = control.getBoundingClientRect();
              if (!rect.width || !rect.height || getComputedStyle(control).visibility === 'hidden') continue;
              const inHeader = !!control.closest('.workspace-header');
              if (!inHeader && rect.top < headerBottom) continue;
              if (rect.bottom > innerHeight || rect.top < 0 || rect.right > innerWidth || rect.left < 0) continue;
              const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
              if (!hit || !(control.contains(hit) || hit.closest('label')?.contains(control))) blocked.push(control.getAttribute('aria-label') ?? control.textContent?.trim().slice(0, 30) ?? control.tagName);
            }
            return blocked;
          });
          const idle = await probe();
          expect(await unreachable()).toEqual([]);
          await page.locator('#upload-file').setInputFiles({ name: 'Zulu.txt', mimeType: 'text/plain', buffer: Buffer.from('upload fixture') });
          await expect(live).toHaveText(`Uploaded to ${library}`);
          const message = live.locator('span.status-message');
          const clamped = () => message.evaluate(node => node.scrollHeight > node.clientHeight + 1);
          const disclosure = page.getByRole('button', { name: 'Show full message', exact: true });
          await expect.poll(async () => (await disclosure.count()) === 1).toBe(await clamped());
          const isClamped = await clamped();
          if (ordinary) expect(isClamped, 'an ordinary long name must show in full').toBe(false);
          // No scroll container may hold the text.
          expect(await live.evaluate(node => ({ tab: node.getAttribute('tabindex'), scrolls: node.scrollHeight > node.clientHeight + 1, overflowY: getComputedStyle(node).overflowY }))).toEqual({ tab: null, scrolls: false, overflowY: 'visible' });
          const shown = await message.evaluate(node => { const r = node.getBoundingClientRect(); return { left: r.left, right: r.right, viewport: innerWidth }; });
          expect(shown.left).toBeGreaterThanOrEqual(0);
          expect(shown.right).toBeLessThanOrEqual(shown.viewport);
          const landed = await probe();
          expect(landed).toEqual({ ...idle, overflow: landed.overflow });
          expect(landed.overflow).toBeLessThanOrEqual(0);
          expect(await unreachable(), 'header and visible controls at rest').toEqual([]);

          if (isClamped) {
            await disclosure.click();
            const dialog = page.getByRole('dialog', { name: 'Full message' });
            await expect(dialog).toHaveText(new RegExp(`Full message\\s*Uploaded to ${library}`));
            const box = (await dialog.boundingBox())!;
            expect(box.x).toBeGreaterThanOrEqual(0);
            expect(box.x + box.width).toBeLessThanOrEqual(width);
            expect(box.y).toBeGreaterThanOrEqual(0);
            expect(box.y + box.height).toBeLessThanOrEqual(height);
            // The dialog scrolls as a whole when the window is short; the text itself stays reachable.
            await page.keyboard.press('Escape');
            await expect(dialog).toBeHidden();
            await expect(disclosure).toBeFocused();
          }

          await page.evaluate(() => scrollTo(0, 300));
          expect(await unreachable(), 'controls after scrolling').toEqual([]);
          await page.evaluate(() => scrollTo(0, 0));

          const dismiss = page.getByRole('button', { name: /^Dismiss (notification|results)$/ });
          const box = (await dismiss.boundingBox())!;
          expect(box.height).toBeGreaterThanOrEqual(touch ? 44 : 28);
          if (touch) expect(box.width).toBeGreaterThanOrEqual(44);
          // A real pointer dismisses the result and never lands on Log out.
          if (touch) await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
          else await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
          await expect(live).toHaveText('');
          expect(logouts).toEqual([]);
          await expect(page.getByRole('button', { name: 'Log out', exact: true })).toBeVisible();
          expect(await probe()).toEqual({ ...idle, overflow: (await probe()).overflow });
        });
      });
    }
  }
}

for (const [width, height] of [[320, 240], [500, 240], [620, 240], [621, 240], [320, 568]]) {
  test(`keyboard focus is never left under the sticky header at ${width}x${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await login(page, 24);
    const rows = page.locator('.file-row');
    const options = rows.nth(0).locator('.options-cell button');
    const nextCheck = rows.nth(1).locator('input[type="checkbox"]');
    const headerBottom = () => page.locator('.workspace-header').evaluate(node => node.getBoundingClientRect().bottom);
    await options.evaluate(button => scrollBy(0, button.getBoundingClientRect().top - 70));
    // A control that is already visible must not make the page jump.
    const before = await page.evaluate(() => scrollY);
    await nextCheck.focus();
    await page.keyboard.press('Shift');
    expect(await page.evaluate(() => scrollY)).toBe(before);
    await page.keyboard.press('Shift+Tab');
    await expect(options).toBeFocused();
    const box = (await options.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(await headerBottom() - 0.5);
    expect(await options.evaluate(button => {
      const rect = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    })).toBe(true);
  });
}

test.describe('full message dialog keeps Close reachable', () => {
  const wide = 'WWMM'.repeat(63) + 'WMW';
  for (const [label, css] of [['normal text', ''], ['200% text', 'html { font-size: 200%; }']]) {
    test(`reading to the end at 320x240 with ${label}`, async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 240 });
      await login(page, 0, wide);
      if (css) await page.addStyleTag({ content: css });
      await page.locator('#upload-file').setInputFiles({ name: 'Zulu.txt', mimeType: 'text/plain', buffer: Buffer.from('upload fixture') });
      const disclosure = page.getByRole('button', { name: 'Show full message', exact: true });
      await disclosure.focus();
      await page.keyboard.press('Enter');
      const dialog = page.getByRole('dialog', { name: 'Full message' });
      const text = dialog.locator('#full-message-text');
      await expect(text).toBeFocused();
      await page.keyboard.press('End');
      await expect.poll(() => text.evaluate(node => node.scrollTop + node.clientHeight >= node.scrollHeight - 1)).toBe(true);
      const close = dialog.getByRole('button', { name: 'Close' });
      const closeBox = (await close.boundingBox())!;
      expect(closeBox.y).toBeGreaterThanOrEqual(0);
      expect(closeBox.y + closeBox.height).toBeLessThanOrEqual(240);
      expect(await close.evaluate(button => {
        const rect = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      })).toBe(true);
      await page.keyboard.press('Tab');
      await expect(close).toBeFocused();
      expect(await close.evaluate(button => button.matches(':focus-visible'))).toBe(true);
      await page.keyboard.press('Enter');
      await expect(dialog).toBeHidden();
      await expect(disclosure).toBeFocused();
      // The pointer path: Close stays tappable after reading to the end.
      await disclosure.click();
      await text.focus();
      await page.keyboard.press('End');
      await close.click();
      await expect(dialog).toBeHidden();
    });
  }
});

test.describe('long result follows the width it has', () => {
  const library = 'Studio North production files for editorial review, supplier handover and final delivery and region-wide quarterly inventory approvals';
  test('widening an existing result removes the truncation and keeps focus on the notice', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 760 });
    await login(page, 0, library);
    await page.locator('#upload-file').setInputFiles({ name: 'Zulu.txt', mimeType: 'text/plain', buffer: Buffer.from('upload fixture') });
    const disclosure = page.getByRole('button', { name: 'Show full message', exact: true });
    await expect(disclosure).toBeVisible();
    const message = page.locator('#file-action-status span.status-message');
    const fits = () => message.evaluate(node => node.scrollHeight <= node.clientHeight + 1);
    expect(await fits()).toBe(false);
    for (const width of [352, 364, 376, 420]) {
      await page.setViewportSize({ width, height: 760 });
      await expect.poll(fits, { message: `inline at ${width}px` }).toBe(true);
      await expect(disclosure).toHaveCount(0);
    }
    await page.setViewportSize({ width: 320, height: 760 });
    await expect(disclosure).toBeVisible();
    await disclosure.focus();
    await page.setViewportSize({ width: 1024, height: 760 });
    await expect(disclosure).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Dismiss results', exact: true })).toBeFocused();
  });
});

for (const [width, height] of [[320, 440], [1280, 440]]) {
  test(`focus reveal leaves Skip and sidebar navigation alone at ${width}x${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await login(page, 24);
    await page.evaluate(() => scrollTo(0, 360));
    const start = await page.evaluate(() => scrollY);
    expect(start).toBe(360);
    const skip = page.locator('a.skip-link');
    const entry = width === 320 ? page.locator('[data-slot="sidebar-trigger"]') : page.locator('a.brand, [data-sidebar="header"] a').first();
    await entry.focus();
    await page.keyboard.press('Shift+Tab');
    if (width === 320) await expect(skip).toBeFocused();
    expect(await page.evaluate(() => scrollY)).toBe(start);
    await skip.focus();
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => scrollY)).toBe(start);
    await page.keyboard.press('Shift+Tab');
    await expect(skip).toBeFocused();
    expect(await page.evaluate(() => scrollY)).toBe(start);
  });
}

test.describe('disclosure decision is steady around its threshold', () => {
  const library = 'Studio North production files for editorial review, supplier handover and final delivery and region-wide quarterly inventory approvals';
  const upload = (page: import('@playwright/test').Page) =>
    page.locator('#upload-file').setInputFiles({ name: 'Zulu.txt', mimeType: 'text/plain', buffer: Buffer.from('upload fixture') });
  const watch = (page: import('@playwright/test').Page) => page.evaluate(() => {
    const counts = { changes: 0 };
    new MutationObserver(records => {
      for (const record of records) for (const node of [...record.addedNodes, ...record.removedNodes]) {
        if (node instanceof HTMLElement && (node.matches('[data-notice-detail]') || node.querySelector('[data-notice-detail]'))) counts.changes++;
      }
    }).observe(document.querySelector('.workspace-status')!, { childList: true, subtree: true });
    (window as unknown as { disclosureChanges: typeof counts }).disclosureChanges = counts;
  });
  const changes = (page: import('@playwright/test').Page) => page.evaluate(() => (window as unknown as { disclosureChanges: { changes: number } }).disclosureChanges.changes);
  const clamped = (page: import('@playwright/test').Page) => page.locator('#file-action-status span.status-message').evaluate(node => node.scrollHeight > node.clientHeight + 1);

  for (const touch of [false, true]) for (const width of [334, 335, 336, 337]) {
    test.describe(`${touch ? 'touch' : 'mouse'}`, () => {
    test.use({ hasTouch: touch });
    test(`a fresh upload at ${width}px mounts the disclosure once or not at all`, async ({ page, browserName }) => {
      test.skip(touch && browserName !== 'chromium', 'Only Chromium reports a coarse pointer for emulated touch.');
      await page.setViewportSize({ width, height: 760 });
      await login(page, 0, library);
      await upload(page);
      await expect(page.locator('#file-action-status')).toHaveText(`Uploaded to ${library}`);
      // The measuring twin must not add a second text match or accessible result.
      await expect(page.getByText(`Uploaded to ${library}`, { exact: true })).toHaveCount(1);
      expect(await page.locator('.status-probe').evaluate(node => node.textContent!.trim())).toBe('');
      await expect(page.getByRole('status').filter({ hasText: 'Uploaded to' })).toHaveCount(1);
      await page.waitForTimeout(250);
      await watch(page);
      await page.waitForTimeout(1500);
      expect(await changes(page), 'the disclosure must not mount and unmount while idle').toBe(0);
      const disclosure = page.getByRole('button', { name: 'Show full message', exact: true });
      if (await disclosure.count()) {
        // Not a false disclosure: the text is still clipped with the button out of the way.
        await page.evaluate(() => { document.querySelector<HTMLElement>('[data-notice-detail]')!.style.display = 'none'; });
        expect(await clamped(page), 'a shown disclosure must hide real truncation').toBe(true);
        await page.evaluate(() => { document.querySelector<HTMLElement>('[data-notice-detail]')!.style.display = ''; });
      } else {
        expect(await clamped(page), 'no disclosure means the text fits').toBe(false);
      }
    });
    test(`resizing to ${width}px keeps focus and mounts steady`, async ({ page, browserName }) => {
      test.skip(touch && browserName !== 'chromium', 'Only Chromium reports a coarse pointer for emulated touch.');
      await page.setViewportSize({ width: 320, height: 760 });
      await login(page, 0, library);
      await upload(page);
      const disclosure = page.getByRole('button', { name: 'Show full message', exact: true });
      await expect(disclosure).toBeVisible();
      await disclosure.focus();
      await page.setViewportSize({ width, height: 760 });
      await page.waitForTimeout(250);
      await watch(page);
      await page.waitForTimeout(1500);
      expect(await changes(page)).toBe(0);
      if (await disclosure.count()) {
        await expect(disclosure).toBeFocused();
        expect(await clamped(page)).toBe(true);
      } else {
        await expect(page.getByRole('button', { name: 'Dismiss results', exact: true })).toBeFocused();
        expect(await clamped(page)).toBe(false);
      }
    });
    });
  }
});

for (const [width, height] of [[1280, 850], [390, 760], [320, 760]]) {
  for (const theme of ['light', 'dark'] as const) {
    test(`one routine file status after upload and rename at ${width}px in ${theme}`, async ({ page, browserName }) => {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme: theme });
      const library = width === 320 ? 'Studio files for production planning and supplier handover' : 'Files';
      const uploaded = `Uploaded to ${library}`;
      await login(page, 24, library);
      await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /dark/ : /^(?!.*dark).*/);
      const live = page.locator('#file-action-status');
      const workspaceTop = () => page.locator('#main-content').evaluate(node => node.getBoundingClientRect().top + scrollY);
      const initialWorkspaceTop = await workspaceTop();
      const announcements = await live.evaluateHandle(node => {
        const messages: string[] = [];
        new MutationObserver(() => {
          const message = node.textContent?.trim();
          if (message) messages.push(message);
        }).observe(node, { subtree: true, childList: true, characterData: true });
        return messages;
      });

      await page.locator('#upload-file').setInputFiles({ name: 'Project notes.txt', mimeType: 'text/plain', buffer: Buffer.from('upload fixture') });
      await expect(live).toHaveText(uploaded);
      await expectStatusToFit(live);
      expect(await workspaceTop()).toBe(initialWorkspaceTop);
      const evidence = process.env.SYLUX_ROUTINE_SCREENSHOTS;
      if (evidence) await page.screenshot({ path: `${evidence}/${browserName}-upload-${width}-${theme}.png`, animations: 'disabled' });
      const options = page.getByRole('button', { name: 'Options for Project notes.txt', exact: true });
      await options.evaluate(button => button.scrollIntoView({ block: 'center' }));
      await expect(live).toBeInViewport();
      const headerIsReachable = () => page.locator('.workspace-header').evaluate(header => {
        const statusStrip = document.querySelector('#file-action-status')!.parentElement!;
        const hitButton = (button: HTMLButtonElement) => {
          const rect = button.getBoundingClientRect();
          return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
        };
        const strip = statusStrip.getBoundingClientRect();
        const band = header.getBoundingClientRect();
        return strip.top >= band.top && strip.bottom <= band.bottom &&
          Array.from(header.querySelectorAll('button')).every(hitButton);
      });
      await expect.poll(headerIsReachable).toBe(true);
      await page.setViewportSize({ width: width === 1280 ? 390 : 1280, height });
      await options.evaluate(button => button.scrollIntoView({ block: 'center' }));
      await expect.poll(headerIsReachable).toBe(true);
      await page.setViewportSize({ width, height });
      await options.evaluate(button => button.scrollIntoView({ block: 'center' }));
      await expect.poll(headerIsReachable).toBe(true);
      await options.focus();
      await page.keyboard.press('Enter');
      await page.getByRole('menuitem', { name: 'Rename', exact: true }).press('Enter');
      await expect(page.getByLabel('New name')).toBeFocused();
      await page.getByLabel('New name').fill('Project notes revised.txt');
      await page.getByRole('button', { name: 'Save name', exact: true }).press('Enter');

      await expect(page.getByRole('button', { name: 'Preview Project notes revised.txt', exact: true })).toBeInViewport();
      await expect(live).toHaveText('Name updated.');
      await expect(live).toBeInViewport();
      await expect(page.getByRole('status').filter({ hasText: /Uploaded to|Name updated\./ })).toHaveCount(1);
      await expect(page.getByText(uploaded, { exact: true })).toHaveCount(0);
      await expect.poll(headerIsReachable).toBe(true);
      expect(await announcements.jsonValue()).toEqual([uploaded, 'Name updated.']);
      const renamedOptions = page.getByRole('button', { name: 'Options for Project notes revised.txt', exact: true });
      await expect(renamedOptions).toBeFocused();
      await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
      await expect.poll(headerIsReachable).toBe(true);
      if (evidence) await page.screenshot({ path: `${evidence}/${browserName}-scrolled-${width}-${theme}.png`, animations: 'disabled' });
      const beforeDismiss = await page.evaluate(() => ({ y: scrollY, max: document.documentElement.scrollHeight - innerHeight }));
      expect(beforeDismiss.y).toBeGreaterThan(0);
      expect(beforeDismiss.y).toBeCloseTo(beforeDismiss.max, 0);
      const row = await renamedOptions.boundingBox();
      const dismiss = page.getByRole('button', { name: 'Dismiss notification', exact: true });
      if (theme === 'dark') {
        await dismiss.focus();
        await page.keyboard.press('Enter');
      } else await dismiss.click();
      await expect(live).toHaveText('');
      await expect(renamedOptions).toBeFocused();
      expect(await page.evaluate(() => scrollY)).toBe(beforeDismiss.y);
      expect(await renamedOptions.boundingBox()).toEqual(row);
      if (evidence) await page.screenshot({ path: `${evidence}/${browserName}-dismissed-${width}-${theme}.png`, animations: 'disabled' });

      await renamedOptions.press('Enter');
      await page.getByRole('menuitem', { name: 'Rename', exact: true }).press('Enter');
      await page.getByLabel('New name').fill('Project notes final.txt');
      await page.getByRole('button', { name: 'Save name', exact: true }).press('Enter');
      await expect(live).toHaveText('Name updated.');
      if (evidence) {
        await page.evaluate(() => scrollTo(0, 0));
        await page.screenshot({ path: `${evidence}/${browserName}-settled-${width}-${theme}.png`, fullPage: true, animations: 'disabled' });
      }

      await page.getByRole('button', { name: 'Refresh folder', exact: true }).press('Enter');
      await expect(live).toHaveText('');
      await expect(page.getByRole('button', { name: 'Refresh folder', exact: true })).toBeEnabled();
      await expect(live).toHaveText('');
      expect(await announcements.jsonValue()).toEqual([uploaded, 'Name updated.', 'Name updated.']);
    });
  }
}

test('dismissing routine status finds visible focus when the previous target is offscreen', async ({ page }) => {
  await login(page, 24);
  await page.locator('#upload-file').setInputFiles({ name: 'Other.txt', mimeType: 'text/plain', buffer: Buffer.from('upload fixture') });
  const status = page.locator('#file-action-status');
  await expect(status).toHaveText('Uploaded to Files');
  const previous = page.getByRole('button', { name: 'Options for Welcome.txt', exact: true });
  await previous.focus();
  await page.setViewportSize({ width: 390, height: 760 });
  await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  await expect(previous).not.toBeInViewport();
  const scrolled = await page.evaluate(() => scrollY);

  await page.getByRole('button', { name: 'Dismiss results', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(status).toHaveText('');
  await expect(page.getByRole('button', { name: 'Toggle Sidebar', exact: true })).toBeFocused();
  expect(await page.evaluate(() => scrollY)).toBe(scrolled);
  await page.evaluate(() => scrollTo(0, 0));
  await expect(page.getByRole('heading', { name: 'Files', exact: true })).toBeInViewport();
});

for (const width of [1280, 390, 320]) {
  test(`first download and rename keep row hit targets fixed at ${width}px`, async ({ page, browserName }) => {
    await page.setViewportSize({ width, height: 760 });
    await login(page, 32);
    await page.route('**/entries/fixture-28/content', route => route.fulfill({
      contentType: 'application/octet-stream',
      body: 'download fixture',
    }));
    const status = page.locator('#file-action-status');
    const options = page.getByRole('button', { name: 'Options for Archive 28.txt', exact: true });
    const next = page.getByRole('button', { name: 'Options for Archive 29.txt', exact: true });
    const geometry = () => next.evaluate(button => {
      const rect = button.getBoundingClientRect();
      return {
        x: rect.x, y: rect.y, width: rect.width, height: rect.height, scroll: window.scrollY,
        hit: button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)),
      };
    });

    await options.evaluate(button => button.scrollIntoView({ block: 'center' }));
    const beforeDownload = await geometry();
    expect(beforeDownload.scroll).toBeGreaterThan(0);
    expect(beforeDownload.hit).toBe(true);
    await options.click();
    const download = page.waitForEvent('download');
    await page.getByRole('menuitem', { name: 'Download', exact: true }).click();
    expect((await download).suggestedFilename()).toBe('Archive 28.txt');
    await expect(status).toHaveText('Download requested. Check your browser for progress.');
    await expectStatusToFit(status);
    await expect.poll(geometry).toEqual(beforeDownload);
    const evidence = process.env.SYLUX_ROUTINE_SCREENSHOTS;
    if (evidence) await page.screenshot({ path: `${evidence}/${browserName}-file-download-${width}.png`, animations: 'disabled' });

    const dismiss = page.getByRole('button', { name: 'Dismiss notification', exact: true });
    await dismiss.click();
    await expect(status).toBeEmpty();
    await expect.poll(geometry).toEqual(beforeDownload);
    await page.mouse.click(beforeDownload.x + beforeDownload.width / 2, beforeDownload.y + beforeDownload.height / 2);
    await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
    await page.getByLabel('New name').fill('Renamed 29.txt');
    await page.getByRole('button', { name: 'Save name', exact: true }).click();
    await expect(status).toHaveText('Name updated.');
    await expect(page.getByRole('dialog')).toBeHidden();
    const renamed = page.getByRole('button', { name: 'Options for Renamed 29.txt', exact: true });
    await expect(renamed).toBeFocused();
    const bounds = (await renamed.boundingBox())!;
    expect({ x: bounds.x, y: bounds.y }).toEqual({ x: beforeDownload.x, y: beforeDownload.y });

    const heading = page.getByRole('heading', { name: 'Files', exact: true });
    const documentTop = () => heading.evaluate(element => element.getBoundingClientRect().top + scrollY);
    const top = await documentTop();
    await dismiss.click();
    await page.evaluate(() => scrollTo(0, 0));
    await expect.poll(documentTop).toBe(top);
    await expect(status).toBeEmpty();
  });
}

test('one routine status through upload, single-file download and rename', async ({ page }) => {
  await login(page);
  const status = page.locator('#file-action-status');
  await page.locator('#upload-file').setInputFiles({ name: 'Other.txt', mimeType: 'text/plain', buffer: Buffer.from('upload fixture') });
  await expect(status).toHaveText('Uploaded to Files');

  await page.getByRole('button', { name: 'Options for Welcome.txt', exact: true }).click();
  const downloadRequested = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: 'Download', exact: true }).click();
  expect((await downloadRequested).suggestedFilename()).toBe('Welcome.txt');
  await expect(status).toHaveText('Download requested. Check your browser for progress.');
  await expect(page.getByText('Uploaded to Files', { exact: true })).toHaveCount(0);

  await page.getByRole('button', { name: 'Options for Other.txt', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  await page.getByLabel('New name').fill('Updated.txt');
  await page.getByRole('button', { name: 'Save name', exact: true }).click();
  await expect(status).toHaveText('Name updated.');
  await expect(page.getByText('Download requested. Check your browser for progress.', { exact: true })).toHaveCount(0);
});

test('search opens nested results and clearing keeps the browsing folder', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  const work = { id: 'folder-1', parent_id: 'root-1', name: 'Work', kind: 'folder' as const, etag: 'work:1' };
  const nested = { id: 'file-nested', parent_id: work.id, name: 'Report%_.txt', kind: 'file' as const, etag: 'nested:1', size: 42 };
  const result = { entry: nested, location: [{ id: 'root-1', parent_id: null, name: 'Files', kind: 'folder', etag: 'root-1:1' }, work] };
  await page.route('**/folders/folder-1/children**', (route) => route.fulfill({ json: { items: [nested], next_cursor: null, has_more: false } }));
  await page.route('**/entries/file-nested/content', (route) => route.fulfill({ status: 200, contentType: 'text/plain', body: 'report' }));
  await page.route('**/entries/search**', (route) => route.fulfill({ json: { items: [new URL(route.request().url()).searchParams.get('q') === 'Work' ? { entry: work, location: result.location.slice(0, 1) } : result], next_cursor: null, has_more: false } }));
  await page.getByRole('button', { name: 'New folder', exact: true }).click();
  await page.getByLabel('Folder name', { exact: true }).fill('Work');
  await page.getByRole('button', { name: 'Create folder' }).click();
  await page.getByRole('button', { name: 'Open Work' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Work' })).toBeVisible();
  const search = page.getByLabel('Search files and folders');
  await search.fill('report%_');
  await expect(page.getByRole('button', { name: 'Preview Report%_.txt' })).toBeVisible();
  await expect(page.locator('.search-location')).toContainText('Files / Work');
  await page.getByRole('button', { name: 'Preview Report%_.txt' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Clear search' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Work' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Preview Report%_.txt' })).toBeVisible();
  await search.fill('Report');
  await page.getByRole('button', { name: 'Open containing folder for Report%_.txt' }).click();
  await expect(search).toHaveValue('');
  await expect(page.getByRole('heading', { level: 1, name: 'Work' })).toBeVisible();
  await search.fill('Work');
  await page.getByRole('button', { name: 'Open Work' }).click();
  await expect(search).toHaveValue('');
  await expect(page.getByRole('heading', { level: 1, name: 'Work' })).toBeVisible();
  expect(await page.locator('body').evaluate((body) => body.scrollWidth <= window.innerWidth)).toBeTruthy();
});

function deepSearchFixtures() {
  const root = { id: 'root-1', parent_id: null, name: 'Files', kind: 'folder', etag: 'root-1:1' };
  const chain = (suffix: 'a' | 'b') => [root, ...Array.from({ length: 8 }, (_, index) => ({
    id: `${suffix}-${index}`, parent_id: index ? `${suffix}-${index - 1}` : root.id,
    name: `Long project archive branch ${suffix.toUpperCase()} ${index + 1}`, kind: 'folder', etag: `${suffix}-${index}:1`,
  }))];
  const longName = 'x'.repeat(160);
  return {
    hits: [
      { entry: { id: 'hit-a', parent_id: 'a-7', name: 'Deep match A.txt', kind: 'file', size: 42, etag: 'hit-a:1' }, location: chain('a') },
      { entry: { id: 'hit-b', parent_id: 'b-7', name: 'Deep match B.txt', kind: 'file', size: 43, etag: 'hit-b:1' }, location: chain('b') },
      { entry: { id: 'hit-long', parent_id: 'long-parent', name: 'Deep match long.txt', kind: 'file', size: 44, etag: 'hit-long:1' }, location: [root, { id: 'long-parent', parent_id: root.id, name: longName, kind: 'folder', etag: 'long-parent:1' }] },
    ],
    parents: { a: 'Long project archive branch A 8', b: 'Long project archive branch B 8' },
  };
}

async function installDeepSearchFixtures(page: import('@playwright/test').Page): Promise<ReturnType<typeof deepSearchFixtures>> {
  const fixtures = deepSearchFixtures();
  await page.route('**/entries/search**', route => route.fulfill({ json: { items: fixtures.hits, next_cursor: null, has_more: false } }));
  for (const folder of ['a-7', 'b-7', 'long-parent']) {
    await page.route(`**/folders/${folder}/children**`, route => route.fulfill({ json: { items: [], next_cursor: null, has_more: false } }));
  }
  return fixtures;
}

async function openSearchResults(page: import('@playwright/test').Page) {
  const search = page.getByLabel('Search files and folders');
  await search.fill('deep match');
  const results = page.getByRole('table', { name: 'Search matches' });
  await expect(results.getByRole('button', { name: 'Open containing folder for Deep match A.txt', exact: true })).toBeVisible();
  await expect(results.getByRole('button', { name: 'Open containing folder for Deep match B.txt', exact: true })).toBeVisible();
  return results;
}

test('search result paths align and containing-folder actions stay distinct at every width', async ({ page }) => {
  await login(page);
  const fixtures = await installDeepSearchFixtures(page);
  const results = await openSearchResults(page);

  const visualDir = process.env.SYLUX_CAPTURE_DIR;
  if (visualDir) await mkdir(visualDir, { recursive: true });
  const viewports = [{ name: 'desktop', width: 1440, height: 1000 }, { name: 'narrow', width: 390, height: 844 }];
  const geometryWidths = [1440, 1100, 960, 800, 620, 600, 390, 320];
  for (const theme of ['light', 'dark'] as const) {
    const themeButton = page.getByRole('button', { name: `Switch to ${theme} mode` });
    if (await themeButton.count()) await themeButton.click();
    for (const width of geometryWidths) {
      await page.setViewportSize({ width, height: width === 1440 ? 1000 : 844 });
      for (const hit of fixtures.hits) {
        const row = results.locator(`[data-entry-id="${hit.entry.id}"]`);
        const path = row.locator('.search-location-path');
        const action = row.getByRole('button', { name: `Open containing folder for ${hit.entry.name}`, exact: true });
        const rowBox = await row.boundingBox();
        const pathBox = await path.boundingBox();
        const actionBox = await action.boundingBox();
        if (width > 620) {
          expect(rowBox && pathBox && pathBox.y).toBeGreaterThanOrEqual((rowBox?.y ?? 0) + 5);
          expect(rowBox && actionBox && (actionBox.y + actionBox.height)).toBeLessThanOrEqual((rowBox?.y ?? 0) + (rowBox?.height ?? 0) - 5);
        }
        expect(pathBox && actionBox && actionBox.y).toBeGreaterThanOrEqual((pathBox?.y ?? 0) + (pathBox?.height ?? 0) + 5);
        const filename = row.locator('.filename');
        expect(await action.evaluate(element => getComputedStyle(element).fontFamily)).toBe(await filename.evaluate(element => getComputedStyle(element).fontFamily));
        await expect(action).toHaveCSS('height', '32px');
        if (width <= 620) {
          await expect.poll(async () => {
            const currentPath = await path.boundingBox();
            const currentFilename = await filename.boundingBox();
            return currentPath && currentFilename ? Math.abs(currentPath.x - currentFilename.x) : Infinity;
          }).toBeLessThanOrEqual(2);
        } else {
          const heading = results.locator('.search-head .file-location');
          await expect.poll(async () => {
            const headingBox = await heading.boundingBox();
            const currentPath = await path.boundingBox();
            return headingBox && currentPath ? Math.abs(headingBox.x - currentPath.x) : Infinity;
          }).toBeLessThanOrEqual(5);
        }
      }
      expect(await page.locator('body').evaluate(body => body.scrollWidth <= window.innerWidth)).toBeTruthy();
      const capture = viewports.find(viewport => viewport.width === width);
      if (visualDir && capture) await page.screenshot({ path: `${visualDir}/${capture.name}-${theme}.png`, fullPage: true });
    }
  }

  for (const viewport of viewports) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    const actionResults = await openSearchResults(page);
    const keyboardAction = actionResults.getByRole('button', { name: 'Open containing folder for Deep match A.txt', exact: true });
    await keyboardAction.focus();
    await keyboardAction.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(keyboardAction).toBeFocused();
    await expect(keyboardAction).toHaveCSS('outline-style', 'solid');
    await expect(keyboardAction).toHaveCSS('outline-width', '2px');
    await keyboardAction.press('Enter');
    await expect(page.getByRole('heading', { level: 1, name: fixtures.parents.a })).toBeVisible();

    const pointerResults = await openSearchResults(page);
    const pointerAction = pointerResults.getByRole('button', { name: 'Open containing folder for Deep match B.txt', exact: true });
    await pointerAction.click();
    await expect(page.getByRole('heading', { level: 1, name: fixtures.parents.b })).toBeVisible();
  }
});

test('search containing-folder action has a 44px target for coarse pointers', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    const page = await context.newPage();
    await login(page);
    await installDeepSearchFixtures(page);
    const results = await openSearchResults(page);
    const action = results.getByRole('button', { name: 'Open containing folder for Deep match A.txt', exact: true });
    await expect(action).toHaveCSS('height', '44px');
    const box = await action.boundingBox();
    expect(box && box.height).toBeGreaterThanOrEqual(44);
    expect(box && box.width).toBeGreaterThanOrEqual(44);
  } finally {
    await context.close();
  }
});

test('search retries, pages, and ignores an obsolete response', async ({ page }) => {
  await login(page);
  const root = { id: 'root-1', parent_id: null, name: 'Files', kind: 'folder', etag: 'root-1:1' };
  const hit = (id: string, name: string) => ({ entry: { id, parent_id: root.id, name, kind: 'folder', etag: `${id}:1` }, location: [root] });
  let fail = true;
  let failNext = true;
  let staleNext = false;
  let fresh = false;
  let release!: () => void;
  let started!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const requested = new Promise<void>((resolve) => { started = resolve; });
  let lateRelease!: () => void;
  let lateStarted!: () => void;
  const lateHeld = new Promise<void>((resolve) => { lateRelease = resolve; });
  const lateRequested = new Promise<void>((resolve) => { lateStarted = resolve; });
  await page.route('**/entries/search**', async (route) => {
    const url = new URL(route.request().url());
    const q = url.searchParams.get('q');
    if (q === 'old') { started(); await held; return route.fulfill({ json: { items: [hit('old', 'Old result')], next_cursor: null, has_more: false } }); }
    if (q === 'late') { lateStarted(); await lateHeld; return route.fulfill({ json: { items: [hit('late', 'Late result')], next_cursor: null, has_more: false } }); }
    if (q === 'zz') return route.fulfill({ json: { items: [], next_cursor: null, has_more: false } });
    if (fail) { fail = false; return route.fulfill({ status: 500, json: { code: 'internal_error' } }); }
    if (url.searchParams.has('cursor')) {
      if (failNext) { failNext = false; return route.fulfill({ status: 500, json: { code: 'internal_error' } }); }
      if (staleNext) { staleNext = false; fresh = true; return route.fulfill({ status: 409, json: { code: 'listing_changed' } }); }
      return route.fulfill({ json: { items: [hit('second', 'Second result')], next_cursor: null, has_more: false } });
    }
    if (fresh) return route.fulfill({ json: { items: [hit('fresh', 'Fresh result')], next_cursor: null, has_more: false } });
    return route.fulfill({ json: { items: [hit('first', 'First result')], next_cursor: 'next', has_more: true } });
  });
  const search = page.getByLabel('Search files and folders');
  await search.focus();
  await page.keyboard.type('first');
  await expect(page.getByText('Search failed')).toBeVisible();
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('button', { name: 'Open First result' })).toBeVisible();
  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(page.getByText('Search failed')).toBeVisible();
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('button', { name: 'Open Second result' })).toBeVisible();
  await page.getByRole('button', { name: 'Previous page' }).click();
  await expect(page.getByRole('button', { name: 'Open First result' })).toBeVisible();
  staleNext = true;
  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(page.getByRole('button', { name: 'Open Fresh result' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Previous page' })).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: 'Search results have been restarted' })).toBeVisible();
  await search.fill('old');
  await requested;
  await search.fill('new');
  await expect(page.getByRole('button', { name: 'Open Fresh result' })).toBeVisible();
  release();
  await expect(page.getByRole('button', { name: 'Open Old result' })).toHaveCount(0);
  await search.fill('zz');
  await expect(page.getByText('No matching files or folders.')).toBeVisible();
  await search.fill('late');
  await lateRequested;
  await expect(page.getByText('Searching…')).toBeVisible();
  await page.getByRole('button', { name: 'Clear search' }).click();
  lateRelease();
  await expect(page.getByRole('button', { name: 'Open Late result' })).toHaveCount(0);
  await expect(page.locator('.file-row').filter({ hasText: 'Welcome.txt' })).toBeVisible();
});

test('clearing search after a rename restores the previous browsing page with fresh entries', async ({ page }) => {
  await login(page);
  let name = 'Later.txt';
  let version = 1;
  const browseRequests: URL[] = [];
  const later = () => ({ id: 'page-two', parent_id: 'root-1', name, kind: 'file', etag: `page-two:${version}`, size: 4 });
  await page.route('**/folders/root-1/children**', (route) => {
    const url = new URL(route.request().url());
    browseRequests.push(url);
    const cursor = url.searchParams.get('cursor');
    if (cursor && cursor !== `page-2:${version}`) return route.fulfill({ status: 409, json: { code: 'listing_changed' } });
    return route.fulfill({ json: { items: cursor ? [later()] : [{ id: 'first', parent_id: 'root-1', name: 'First.txt', kind: 'file', etag: 'first:1', size: 4 }], next_cursor: cursor ? null : `page-2:${version}`, has_more: !cursor } });
  });
  await page.route('**/entries/page-two', (route) => {
    if (route.request().method() === 'PATCH') {
      if (route.request().headers()['if-match'] !== later().etag) return route.fulfill({ status: 412, json: { code: 'stale_etag' } });
      name = (route.request().postDataJSON() as { name: string }).name;
      version++;
    }
    return route.fulfill({ json: later() });
  });
  await page.route('**/entries/search**', (route) => route.fulfill({ json: { items: name.toLowerCase().includes('later') ? [{ entry: later(), location: [{ id: 'root-1', parent_id: null, name: 'Files', kind: 'folder', etag: 'root-1:1' }] }] : [], next_cursor: null, has_more: false } }));
  await chooseFolderSort(page, 'Size', 'descending');
  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(page.getByRole('button', { name: 'Preview Later.txt' })).toBeVisible();
  await page.getByLabel('Search files and folders').fill('Later');
  await page.getByRole('button', { name: 'Options for Later.txt' }).click();
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await page.getByLabel('New name').fill('Later revised.txt');
  await page.getByRole('button', { name: 'Save name' }).click();
  await expect(page.getByRole('button', { name: 'Preview Later revised.txt' })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Name updated.' })).toBeVisible();
  await page.getByRole('button', { name: 'Options for Later revised.txt' }).click();
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await page.getByLabel('New name').fill('Updated.txt');
  await page.getByRole('button', { name: 'Save name' }).click();
  await expect(page.getByText('No matching files or folders.')).toBeVisible();
  await page.getByRole('button', { name: 'Clear search' }).click();
  await expect(page.getByRole('button', { name: 'Preview First.txt' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Previous page' })).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: 'This folder changed. The listing has been restarted.' })).toBeVisible();
  await expect(folderSortHeader(page, 'Size')).toHaveAttribute('aria-sort', 'descending');
  expect(browseRequests.slice(-2).map(url => ({ sort: url.searchParams.get('sort'), cursor: url.searchParams.get('cursor') }))).toEqual([
    { sort: 'size_desc', cursor: 'page-2:1' },
    { sort: 'size_desc', cursor: null },
  ]);
});

test('late search responses cannot appear after navigation or sign-out', async ({ page }) => {
  await login(page);
  let navigationRelease!: () => void;
  let navigationStarted!: () => void;
  const navigationHeld = new Promise<void>((resolve) => { navigationRelease = resolve; });
  const navigationRequested = new Promise<void>((resolve) => { navigationStarted = resolve; });
  let logoutRelease!: () => void;
  let logoutStarted!: () => void;
  const logoutHeld = new Promise<void>((resolve) => { logoutRelease = resolve; });
  const logoutRequested = new Promise<void>((resolve) => { logoutStarted = resolve; });
  await page.route('**/entries/search**', async (route) => {
    const query = new URL(route.request().url()).searchParams.get('q');
    if (query === 'navigation') { navigationStarted(); await navigationHeld; }
    if (query === 'logout') { logoutStarted(); await logoutHeld; }
    return route.fulfill({ json: { items: [{ entry: { id: query, parent_id: 'root-1', name: 'Private result', kind: 'folder', etag: 'g1' }, location: [{ id: 'root-1', parent_id: null, name: 'Files', kind: 'folder', etag: 'root-1:1' }] }], next_cursor: null, has_more: false } });
  });
  const search = page.getByLabel('Search files and folders');
  await search.fill('navigation');
  await navigationRequested;
  await page.getByRole('button', { name: 'Trash', exact: true }).click();
  navigationRelease();
  await expect(page.getByRole('heading', { name: 'Trash', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open Private result' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await search.fill('logout');
  await logoutRequested;
  await signOut(page);
  logoutRelease();
  await expect(page.getByRole('heading', { name: 'Sign in to Sylux' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open Private result' })).toHaveCount(0);
});

test('search validates a long Unicode query before sending it and returns focus on clear', async ({ page }) => {
  await login(page);
  let requests = 0;
  await page.route('**/entries/search**', (route) => { requests++; return route.fulfill({ json: { items: [], next_cursor: null, has_more: false } }); });
  const search = page.getByLabel('Search files and folders');
  await search.fill('界'.repeat(86));
  await expect(page.getByRole('alert')).toContainText('Search is too long. Try a shorter name.');
  expect(requests).toBe(0);
  const clear = page.getByRole('button', { name: 'Clear search' });
  await clear.focus();
  await page.keyboard.press('Enter');
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('');
});

test('mock search cursors support Unicode and reject malformed or stale pages', async () => {
  const mock = new MockTransport();
  await mock.request('/auth/local', { method: 'POST', body: { handle: 'owner' } });
  const first = await mock.request<{ id: string; etag: string }>('/folders/root/children', { method: 'POST', body: { name: '資料📁 A' } });
  await mock.request('/folders/root/children', { method: 'POST', body: { name: '資料📁 B' } });
  const page = await mock.request<{ items: Array<{ entry: { name: string } }>; next_cursor: string }>('/entries/search?q=%E8%B3%87%E6%96%99%F0%9F%93%81&limit=1');
  expect(page.items).toHaveLength(1);
  const next = await mock.request<{ items: Array<{ entry: { name: string } }> }>(`/entries/search?q=%E8%B3%87%E6%96%99%F0%9F%93%81&limit=1&cursor=${encodeURIComponent(page.next_cursor)}`);
  expect(next.items[0]?.entry.name).toBe('資料📁 B');
  await expect(mock.request(`/entries/search?q=%E8%B3%87%E6%96%99%F0%9F%93%81&cursor=${encodeURIComponent(btoa('null'))}`)).rejects.toMatchObject({ status: 400 });
  await mock.request(`/entries/${first.id}`, { method: 'DELETE', headers: { 'If-Match': first.etag } });
  await expect(mock.request(`/entries/search?q=%E8%B3%87%E6%96%99%F0%9F%93%81&cursor=${encodeURIComponent(page.next_cursor)}`)).rejects.toMatchObject({ status: 409 });
});

test('successful search refresh clears move uncertainty', async ({ page }) => {
  await login(page);
  await page.route('**/entries/search**', (route) => route.fulfill({ json: { items: [{ entry: { id: 'file-1', parent_id: 'root-1', name: 'Welcome.txt', kind: 'file', etag: '"g1"', size: 13 }, location: [{ id: 'root-1', parent_id: null, name: 'Files', kind: 'folder', etag: 'root-1:1' }] }], next_cursor: null, has_more: false } }));
  await page.route('**/folders/folder-1/children**', (route) => route.fulfill({ json: { items: [], next_cursor: null, has_more: false } }));
  await page.route('**/entries/file-1/move', (route) => route.fulfill({ status: 500, json: { code: 'internal_error' } }));
  await page.getByRole('button', { name: 'New folder', exact: true }).click();
  await page.getByLabel('Folder name', { exact: true }).fill('Work');
  await page.getByRole('button', { name: 'Create folder' }).click();
  await page.getByLabel('Search files and folders').fill('Welcome');
  await page.getByRole('button', { name: 'Options for Welcome.txt' }).click();
  await page.getByRole('menuitem', { name: 'Move', exact: true }).click();
  await page.getByLabel('Destination folders').getByRole('button', { name: 'Work' }).click();
  await page.getByRole('button', { name: 'Move here' }).click();
  await expect(page.getByRole('button', { name: 'Close and refresh files' })).toBeVisible();
  await page.getByRole('button', { name: 'Close and refresh files' }).click();
  await expect(page.getByRole('button', { name: 'Options for Welcome.txt' })).toBeVisible();
  await page.getByRole('button', { name: 'Options for Welcome.txt' }).click();
  await expect(page.getByRole('menuitem', { name: 'Move', exact: true })).toBeEnabled();
});

test('narrow viewport keeps sign-in visible', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto('/#files/root-1');
  await expect(page.getByLabel('Account name')).toBeVisible();
  await expect(page.locator('footer')).toHaveCount(0);
  expect(await page.locator('body').evaluate((body) => body.scrollWidth <= window.innerWidth)).toBeTruthy();
});

test('dark mode follows the system until changed and persists across reloads', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/#files/root-1');
  const toggle = page.getByRole('button', { name: /Switch to (dark|light) mode/ });
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('html')).toHaveClass(/dark/);

  await page.emulateMedia({ colorScheme: 'light' });
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await toggle.click();
  await expect(page.locator('html')).toHaveClass(/dark/);
  await page.reload();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('html')).toHaveClass(/dark/);
  await toggle.click();
  await page.reload();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('html')).not.toHaveClass(/dark/);
});

test('keyboard sign-in and rename dialog restore focus', async ({ page }) => {
  await installBackend(page);
  await page.goto('/#files/root-1');
  await page.getByLabel('Account name').focus();
  await page.keyboard.type('owner');
  await page.keyboard.press('Tab');
  await page.keyboard.type('mock-password');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  const rename = page.getByRole('button', { name: 'Options for Welcome.txt', exact: true });
  await rename.focus();
  await page.keyboard.press('Enter');
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  await expect(page.getByLabel('New name')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(rename).toBeFocused();
});

test('delete confirmation and restore work at mobile width', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  await page.getByRole('button', { name: 'Options for Welcome.txt', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('Move this file to Trash. You can restore it to its original location later.');
  await page.getByRole('button', { name: 'Move to Trash' }).click();
  await expect(page.locator('.file-row').filter({ hasText: 'Welcome.txt' })).toHaveCount(0);
  await page.locator('[data-slot=sidebar-trigger]').click();
  await page.getByRole('button', { name: 'Trash', exact: true }).click();
  await page.getByRole('button', { name: 'Restore Welcome.txt' }).click();
  await expect(page.getByRole('heading', { name: 'Trash', exact: true })).toBeVisible();
  await page.locator('[data-slot=sidebar-trigger]').click();
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await expect(page.locator('.file-row').filter({ hasText: 'Welcome.txt' })).toBeVisible();
  expect(await page.locator('body').evaluate((body) => body.scrollWidth <= window.innerWidth)).toBeTruthy();
});


test('deleted names stay with their session when a request finishes late', async ({ page }) => {
  await installBackend(page);
  let active = 'owner';
  let count = 0;
  let release!: () => void;
  let started!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const requested = new Promise<void>((resolve) => { started = resolve; });
  await page.route('**/auth/local', async (route) => {
    active = (route.request().postDataJSON() as { handle: string }).handle;
    await route.fulfill({ json: { account_id: active, handle: active, role: 'user', csrf_token: 'session-csrf' } });
  });
  await page.route('**/trash?*', async (route) => {
    const actor = active;
    if (actor === 'owner' && ++count === 2) { started(); await held; }
    const item = actor === 'owner' ? [{ id: 'private', name: 'Private A', kind: 'file', parent_id: 'root-1', etag: 'a', library_name: 'Files', original_path: [] }] : [];
    await route.fulfill({ json: { items: item, next_cursor: null, has_more: false } });
  });
  await page.goto('/#files/root-1');
  await page.getByLabel('Account name').fill('owner');
  await page.getByLabel('Password').fill('mock-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Restore Private A' })).toBeVisible();
  await page.getByRole('button', { name: 'Refresh trash' }).click();
  await requested;
  await signOut(page);
  await page.getByLabel('Account name').fill('second');
  await page.getByLabel('Password').fill('mock-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Trash' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: /^Trash is empty!$/ })).toBeVisible();
  const lateResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/trash');
  release();
  await lateResponse;
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.getByRole('button', { name: 'Restore Private A' })).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: /^Trash is empty!$/ })).toBeVisible();
});

test('trash entries show their original folders for duplicate names', async ({ page }) => {
  await installBackend(page);
  await page.route('**/trash?*', (route) => route.fulfill({ json: { items: [
    { id: 'a', name: 'notes.txt', kind: 'file', parent_id: 'a-folder', etag: 'a', library_name: 'Files', original_path: ['Work'] },
    { id: 'b', name: 'notes.txt', kind: 'file', parent_id: 'b-folder', etag: 'b', library_name: 'Files', original_path: ['Home'] },
  ], next_cursor: null, has_more: false } }));
  await page.goto('/#files/root-1');
  await page.getByLabel('Account name').fill('owner');
  await page.getByLabel('Password').fill('mock-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(page.locator('.trash-row').filter({ hasText: 'notes.txt' })).toHaveCount(2);
  await expect(page.locator('.trash-row').filter({ hasText: 'Files / Work' })).toBeVisible();
  await expect(page.locator('.trash-row').filter({ hasText: 'Files / Home' })).toBeVisible();
});


test('sign out hides account controls until the logout request finishes', async ({ page }) => {
  await installBackend(page);
  let release!: () => void;
  let started!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const requested = new Promise<void>((resolve) => { started = resolve; });
  let actor = 'owner';
  await page.route('**/auth/local', (route) => {
    actor = (route.request().postDataJSON() as { handle: string }).handle;
    return route.fulfill({ json: { account_id: actor, handle: actor, role: 'user', csrf_token: 'session-csrf' } });
  });
  await page.route('**/trash?*', (route) => route.fulfill({ json: { items: actor === 'owner' ? [{ id: 'secret', name: 'Private A', kind: 'file', parent_id: 'root-1', etag: 'a', library_name: 'Files', original_path: [] }] : [], next_cursor: null, has_more: false } }));
  await page.route('**/auth/logout', async (route) => { started(); await held; await route.fulfill({ status: 204 }); });
  await page.goto('/#files/root-1');
  await page.getByLabel('Account name').fill('owner');
  await page.getByLabel('Password').fill('mock-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Restore Private A' })).toBeVisible();
  await signOut(page);
  await requested;
  await expect(page.getByText('Signing out…')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Trash', exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Account name')).toHaveCount(0);
  release();
  await expect(page.getByLabel('Account name')).toBeVisible();
  await page.getByLabel('Account name').fill('second');
  await page.getByLabel('Password').fill('mock-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: /^Trash is empty!$/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Restore Private A' })).toHaveCount(0);
});

test('identical deleted names and paths have distinct references', async ({ page }) => {
  await installBackend(page);
  await page.route('**/trash?*', (route) => route.fulfill({ json: { items: [
    { id: 'newer-entry', name: 'notes.txt', kind: 'file', parent_id: 'new-folder', etag: 'b', library_name: 'Files', original_path: ['Work'] },
    { id: 'older-entry', name: 'notes.txt', kind: 'file', parent_id: 'old-folder', etag: 'a', library_name: 'Files', original_path: ['Work'] },
  ], next_cursor: null, has_more: false } }));
  await page.goto('/#files/root-1');
  await page.getByLabel('Account name').fill('owner');
  await page.getByLabel('Password').fill('mock-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(page.locator('.trash-row').filter({ hasText: 'Item reference: older-entry' })).toBeVisible();
  await expect(page.locator('.trash-row').filter({ hasText: 'Item reference: newer-entry' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Restore notes.txt.*item reference older-entry/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /Restore notes.txt.*item reference newer-entry/ })).toBeVisible();
});

test('account screens create, reset, disable and change passwords', async ({ page }) => {
  await login(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  const create = page.getByRole('dialog', { name: 'Create account', exact: true });
  await create.getByLabel('Account name').fill('second');
  await create.getByLabel('Password', { exact: true }).fill('long enough password');
  await create.getByLabel('Confirm password', { exact: true }).fill('long enough password');
  await create.getByRole('button', { name: 'Create account', exact: true }).click();
  await expect(page.getByText('second', { exact: true })).toBeVisible();
  await accountAction(page, 'Reset password');
  const reset = page.getByRole('dialog', { name: 'Reset password for second' });
  await reset.getByLabel('New password', { exact: true }).fill('another long password');
  await reset.getByRole('button', { name: 'Reset password', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Password reset');
  await expect(page.getByRole('heading', { name: 'Accounts', exact: true })).toBeFocused();
  await accountAction(page, 'Disable');
  await page.getByRole('dialog', { name: 'Disable second?' }).getByRole('button', { name: 'Disable account', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Disabled', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Accounts', exact: true })).toBeFocused();
  await page.getByRole('button', { name: 'Account', exact: true }).click();
  await page.getByRole('button', { name: 'Change password', exact: true }).click();
  await page.getByLabel('Current password').fill('old long password');
  await page.getByLabel('New password', { exact: true }).fill('new long password');
  await page.getByRole('dialog', { name: 'Change password', exact: true }).getByRole('button', { name: 'Change password', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Password changed');
  await expect(page.getByRole('heading', { name: 'Sign in to Sylux' })).toBeVisible();
});

test('account creation requires matching passwords and keeps keyboard toggles accessible', async ({ page }) => {
  await login(page);
  let createRequests = 0;
  let createdBody: { handle: string; password: string } | undefined;
  page.on('request', (request) => {
    if (request.url().endsWith('/accounts') && request.method() === 'POST') {
      createRequests++;
      createdBody = request.postDataJSON() as { handle: string; password: string };
    }
  });
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Create account', exact: true });
  const password = dialog.getByLabel('Password', { exact: true });
  const confirmation = dialog.getByLabel('Confirm password', { exact: true });
  await expect(password).toHaveAttribute('type', 'password');
  await expect(confirmation).toHaveAttribute('type', 'password');
  await dialog.getByLabel('Account name').fill('second');
  await password.fill('long enough password');
  await confirmation.fill('long enough password');
  await dialog.getByRole('button', { name: 'Show password', exact: true }).focus();
  await page.keyboard.press('Space');
  await expect(dialog.getByRole('button', { name: 'Hide password', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(password).toHaveAttribute('type', 'text');
  await expect(password).toHaveValue('long enough password');
  await page.keyboard.press('Space');
  await expect(password).toHaveAttribute('type', 'password');
  const confirmationToggle = dialog.locator('button[aria-controls="account-password-confirmation"]');
  await expect(confirmationToggle).toHaveAttribute('aria-controls', 'account-password-confirmation');
  await confirmationToggle.focus();
  await page.keyboard.press('Space');
  await expect(dialog.getByRole('button', { name: 'Hide confirmation', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(confirmation).toHaveAttribute('type', 'text');
  await expect(confirmation).toHaveValue('long enough password');
  await expect(confirmationToggle).toBeFocused();
  await page.keyboard.press('Space');
  await expect(confirmation).toHaveAttribute('type', 'password');

  await confirmation.fill('');
  await dialog.getByRole('button', { name: 'Create account', exact: true }).click();
  await expect(confirmation).toBeFocused();
  expect(createRequests).toBe(0);
  await confirmation.fill('different long password');
  await dialog.getByRole('button', { name: 'Create account', exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveText('Passwords do not match.');
  await expect(dialog.getByLabel('Account name')).toHaveValue('second');
  expect(createRequests).toBe(0);

  await confirmation.fill('long enough password');
  await dialog.getByRole('button', { name: 'Create account', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(createRequests).toBe(1);
  expect(createdBody).toEqual({ handle: 'second', password: 'long enough password' });
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  const reopened = page.getByRole('dialog', { name: 'Create account', exact: true });
  await expect(reopened.getByLabel('Account name')).toHaveValue('');
  await expect(reopened.getByLabel('Password', { exact: true })).toHaveValue('');
  await expect(reopened.getByLabel('Confirm password', { exact: true })).toHaveValue('');
  await expect(reopened.getByRole('button', { name: 'Show password', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await expect(reopened.getByRole('button', { name: 'Show confirmation', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await reopened.getByLabel('Account name').fill('draft');
  await reopened.getByLabel('Password', { exact: true }).fill('draft password value');
  await reopened.getByLabel('Confirm password', { exact: true }).fill('draft password value');
  await reopened.getByRole('button', { name: 'Show password', exact: true }).click();
  await reopened.getByRole('button', { name: 'Show confirmation', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(reopened).toBeHidden();
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  let cleared = page.getByRole('dialog', { name: 'Create account', exact: true });
  await expect(cleared.getByLabel('Account name')).toHaveValue('draft');
  await expect(cleared.getByLabel('Password', { exact: true })).toHaveValue('');
  await expect(cleared.getByLabel('Confirm password', { exact: true })).toHaveValue('');
  await expect(cleared.getByRole('button', { name: 'Show password', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await expect(cleared.getByRole('button', { name: 'Show confirmation', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await cleared.getByLabel('Password', { exact: true }).fill('draft password value');
  await cleared.getByLabel('Confirm password', { exact: true }).fill('draft password value');
  await cleared.getByRole('button', { name: 'Show password', exact: true }).click();
  await cleared.getByRole('button', { name: 'Show confirmation', exact: true }).click();
  await page.mouse.click(8, 8);
  await expect(cleared).toBeHidden();
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  cleared = page.getByRole('dialog', { name: 'Create account', exact: true });
  await expect(cleared.getByLabel('Password', { exact: true })).toHaveValue('');
  await expect(cleared.getByLabel('Confirm password', { exact: true })).toHaveValue('');
  await expect(cleared.getByRole('button', { name: 'Show password', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await expect(cleared.getByRole('button', { name: 'Show confirmation', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await cleared.getByRole('button', { name: 'Cancel', exact: true }).click();
});

test('account creation stays open while pending and retains values on server error', async ({ page }) => {
  await login(page);
  let release!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/accounts', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    started();
    await gate;
    await route.fulfill({ status: 500 });
  });
  let createRequests = 0;
  page.on('request', (request) => {
    if (request.url().endsWith('/accounts') && request.method() === 'POST') createRequests++;
  });
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  let dialog = page.getByRole('dialog', { name: 'Create account', exact: true });
  await dialog.getByLabel('Account name').fill('unfinished');
  await dialog.getByLabel('Password', { exact: true }).fill('unfinished password');
  await dialog.getByLabel('Confirm password', { exact: true }).fill('unfinished password');
  await dialog.getByRole('button', { name: 'Create account', exact: true }).click();
  await waiting;
  await dialog.locator('form').evaluate((form) => (form as HTMLFormElement).requestSubmit());
  expect(createRequests).toBe(1);
  await expect(dialog.locator('form')).toHaveAttribute('aria-busy', 'true');
  await expect(dialog.getByRole('button', { name: 'Creating…', exact: true })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await page.mouse.click(8, 8);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(dialog).toBeVisible();
  release();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('alert')).toHaveText('Account could not be created. Check the name and password, then try again.');
  await expect(dialog.getByLabel('Account name')).toHaveValue('unfinished');
  await expect(dialog.getByLabel('Password', { exact: true })).toHaveValue('unfinished password');
  await expect(dialog.getByLabel('Confirm password', { exact: true })).toHaveValue('unfinished password');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toBeHidden();
  await page.locator('#main-content').getByRole('button', { name: 'Create account', exact: true }).click();
  dialog = page.getByRole('dialog', { name: 'Create account', exact: true });
  await expect(dialog.getByLabel('Password', { exact: true })).toHaveValue('');
  await expect(dialog.getByLabel('Confirm password', { exact: true })).toHaveValue('');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
});

test('account creation fits desktop and narrow layouts in both themes', async ({ page }) => {
  await login(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  for (const viewport of [{ width: 1280, height: 800 }, { width: 360, height: 800 }]) {
    await page.setViewportSize(viewport);
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /dark/ : /^(?!.*dark).*/);
      await page.locator('#main-content').getByRole('button', { name: 'Create account', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Create account', exact: true });
      await expect(dialog.getByLabel('Password', { exact: true })).toBeVisible();
      await expect(dialog.getByLabel('Confirm password', { exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
      await page.screenshot({ path: test.info().outputPath(`account-${viewport.width}-${theme}.png`), animations: 'disabled' });
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    }
  }
});

test('settings tab selection draws only the underline and keeps keyboard focus visible', async ({ page }) => {
  await login(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeFocused();

  const accounts = page.getByRole('button', { name: 'Accounts', exact: true });
  const instance = page.getByRole('button', { name: 'Instance', exact: true });
  const borders = await accounts.evaluate((element) => {
    const style = getComputedStyle(element);
    return [style.borderTopColor, style.borderRightColor, style.borderBottomColor, style.borderLeftColor];
  });
  expect(borders[0]).toBe('rgba(0, 0, 0, 0)');
  expect(borders[1]).toBe('rgba(0, 0, 0, 0)');
  expect(borders[2]).not.toBe('rgba(0, 0, 0, 0)');
  expect(borders[3]).toBe('rgba(0, 0, 0, 0)');

  await accounts.focus();
  await page.keyboard.press('Tab');
  await expect(instance).toBeFocused();
  await expect(instance).toHaveCSS('outline-style', 'solid');
  await instance.click();
  await expect(instance).toHaveAttribute('aria-current', 'page');
});

test('logging out clears account form secrets before another sign-in', async ({ page }) => {
  await login(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  let create = page.getByRole('dialog', { name: 'Create account', exact: true });
  await create.getByLabel('Account name').fill('second');
  await create.getByLabel('Password', { exact: true }).fill('temporary password');
  await create.getByLabel('Confirm password', { exact: true }).fill('temporary password');
  await create.getByRole('button', { name: 'Create account', exact: true }).click();
  await expect(create).toBeHidden();
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await create.getByLabel('Account name').fill('unfinished');
  await create.getByLabel('Password', { exact: true }).fill('unfinished password');
  await create.getByLabel('Confirm password', { exact: true }).fill('unfinished password');
  await create.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Account', exact: true }).click();
  await page.getByRole('button', { name: 'Change password', exact: true }).click();
  await page.getByLabel('Current password').fill('private current password');
  await page.getByLabel('New password', { exact: true }).fill('private new password');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await accountAction(page, 'Reset password');
  await page.getByRole('dialog').getByLabel('New password', { exact: true }).fill('private reset password');
  await signOut(page, true);
  await expect(page.getByRole('heading', { name: 'Sign in to Sylux' })).toBeVisible();
  await page.getByLabel('Account name').fill('owner');
  await page.getByLabel('Password', { exact: true }).fill('mock-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Account', exact: true }).click();
  await page.getByRole('button', { name: 'Change password', exact: true }).click();
  await expect(page.getByLabel('Current password')).toHaveValue('');
  await expect(page.getByLabel('New password', { exact: true })).toHaveValue('');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  create = page.getByRole('dialog', { name: 'Create account', exact: true });
  await expect(create.getByLabel('Account name')).toHaveValue('');
  await expect(create.getByLabel('Password', { exact: true })).toHaveValue('');
  await create.getByRole('button', { name: 'Cancel', exact: true }).click();
  await accountAction(page, 'Reset password');
  await expect(page.getByRole('dialog').getByLabel('New password', { exact: true })).toHaveValue('');
});


test('late account list cannot replace the next session list', async ({ page }) => {
  await login(page);
  let release!: () => void;
  let started!: (request: Request) => void;
  const waiting = new Promise<Request>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let settled!: () => void;
  const oldRouteSettled = new Promise<void>(resolve => { settled = resolve; });
  let requests = 0;
  await page.route('**/accounts', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    requests++;
    if (requests === 1) {
      started(route.request());
      await gate;
      await route.fulfill({ json: [{ account_id: 'old', handle: 'old-private-name', role: 'user', enabled: true }] });
      return settled();
    }
    return route.fulfill({ json: [{ account_id: 'new', handle: 'new-account', role: 'user', enabled: true }] });
  });
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const oldRequest = await waiting;
  const aborted = page.waitForEvent('requestfailed', request => request === oldRequest);
  await signOut(page);
  await aborted;
  await expect(page.getByRole('heading', { name: 'Sign in to Sylux' })).toBeVisible();
  await page.getByLabel('Account name').fill('owner');
  await page.getByLabel('Password', { exact: true }).fill('mock-password');
  await page.getByRole('button', { name: /sign in/i }).last().click();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.getByText('new-account', { exact: true })).toBeVisible();
  release();
  await oldRouteSettled;
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(page.getByText('old-private-name')).toHaveCount(0);
  await expect(page.getByText('new-account', { exact: true })).toBeVisible();
});

test('late password change cannot end the next session', async ({ page }) => {
  await login(page);
  let release!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/me/password', async (route) => {
    started(); await gate; await route.fulfill({ status: 204 });
  });
  await page.getByRole('button', { name: 'Account', exact: true }).click();
  await page.getByRole('button', { name: 'Change password', exact: true }).click();
  await page.getByLabel('Current password').fill('old long password');
  await page.getByLabel('New password').fill('new long password');
  await page.getByRole('dialog', { name: 'Change password', exact: true }).getByRole('button', { name: 'Change password', exact: true }).click();
  await waiting;
  await signOut(page, true);
  await expect(page.getByRole('heading', { name: 'Sign in to Sylux' })).toBeVisible();
  await page.getByLabel('Account name').fill('owner');
  await page.getByLabel('Password', { exact: true }).fill('mock-password');
  await page.getByRole('button', { name: /sign in/i }).last().click();
  await page.getByRole('navigation', { name: 'Storage', exact: true }).getByRole('button', { name: 'Files', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Files', level: 1 })).toBeVisible();
  const oldResponse = page.waitForResponse((response) => response.url().endsWith('/me/password'));
  release();
  await oldResponse;
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(page.getByRole('heading', { name: 'Files', level: 1 })).toBeVisible();
});

test('late library list cannot replace the next session workspace', async ({ page }) => {
  await installBackend(page);
  let release!: () => void;
  let started!: (request: Request) => void;
  const waiting = new Promise<Request>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let settled!: () => void;
  const oldRouteSettled = new Promise<void>((resolve) => { settled = resolve; });
  let requests = 0;
  await page.route((url) => url.pathname === '/libraries', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const old = ++requests === 1;
    if (old) {
      started(route.request());
      await gate;
    }
    const rootId = old ? 'old-root' : 'new-root';
    await route.fulfill({ json: { items: [{ id: rootId, parent_id: null, name: old ? 'Old private library' : 'New library', kind: 'folder', etag: 'root:1' }] } });
    if (old) settled();
  });
  await page.route((url) => url.pathname === '/folders/new-root/children', (route) => route.fulfill({ json: { items: [{ id: 'new-file', parent_id: 'new-root', name: 'New session file', kind: 'file', size: 1, etag: 'file:1' }], next_cursor: null, has_more: false } }));
  await page.route((url) => url.pathname === '/folders/old-root/children', (route) => route.fulfill({ json: { items: [{ id: 'old-file', parent_id: 'old-root', name: 'Old private file', kind: 'file', size: 1, etag: 'file:1' }], next_cursor: null, has_more: false } }));
  await page.goto('/');
  await page.getByLabel('Account name').fill('owner');
  await page.getByLabel('Password').fill('mock-password');
  await page.getByRole('button', { name: /sign in/i }).last().click();
  const oldRequest = await waiting;
  const oldFailed = page.waitForEvent('requestfailed', (request) => request === oldRequest);
  await signOut(page);
  await oldFailed;
  await expect(page.getByRole('heading', { name: 'Sign in to Sylux' })).toBeVisible();
  await page.getByLabel('Account name').fill('owner');
  await page.getByLabel('Password').fill('mock-password');
  await page.getByRole('button', { name: /sign in/i }).last().click();
  await expect(page.getByText('New session file')).toBeVisible();
  release();
  await oldRouteSettled;
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(page.getByText(/^Old private (file|library)$/)).toHaveCount(0);
  await expect(page.getByText('New session file')).toBeVisible();
});

test('late folder listing cannot replace the next session listing', async ({ page }) => {
  await login(page);
  let release!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let requests = 0;
  await page.route((url) => url.pathname === '/folders/root-1/children', async (route) => {
    requests++;
    const old = requests === 1;
    if (old) { started(); await gate; }
    return route.fulfill({ json: { items: [{ id: old ? 'old' : 'new', parent_id: 'root-1', name: old ? 'Old private file' : 'New session file', kind: 'file', size: 1, etag: 'file:1' }], next_cursor: null, has_more: false } });
  });
  await page.getByRole('button', { name: 'Refresh folder' }).click();
  await waiting;
  await signOut(page);
  await expect(page.getByRole('heading', { name: 'Sign in to Sylux' })).toBeVisible();
  await page.getByLabel('Account name').fill('owner');
  await page.getByLabel('Password').fill('mock-password');
  await page.getByRole('button', { name: /sign in/i }).last().click();
  await page.getByRole('navigation', { name: 'Storage', exact: true }).getByRole('button', { name: 'Files', exact: true }).click();
  await expect(page.getByText('New session file')).toBeVisible();
  const oldResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/folders/root-1/children');
  release(); await oldResponse; await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(page.getByText('Old private file')).toHaveCount(0);
  await expect(page.getByText('New session file')).toBeVisible();
});

test('late upload ticket cannot continue in the next session', async ({ page }) => {
  await login(page);
  let release!: () => void; let started!: () => void; let admissions = 0;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const waiting = new Promise<void>((resolve) => { started = resolve; });
  await page.route('**/mutation-tickets', async (route) => { started(); await gate; await route.fulfill({ json: { mutation_id: 'old-upload', ticket: 'old-ticket', expires_at: 1893456000, max_chunk_length: 8 * 1024 * 1024 }, status: 201 }); });
  await page.route('**/uploads', async (route) => { admissions++; await route.fallback(); });
  await page.getByLabel('Choose files to upload').setInputFiles({ name: 'private-old-name.txt', mimeType: 'text/plain', buffer: Buffer.from('old') });
  await waiting;
  await signOut(page);
  await expect(page.getByRole('heading', { name: 'Sign in to Sylux' })).toBeVisible();
  await page.getByLabel('Account name').fill('owner'); await page.getByLabel('Password').fill('mock-password');
  await page.getByRole('button', { name: /sign in/i }).last().click();
  await page.getByRole('navigation', { name: 'Storage', exact: true }).getByRole('button', { name: 'Files', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Files', level: 1 })).toBeVisible();
  const response = page.waitForResponse((r) => new URL(r.url()).pathname === '/mutation-tickets');
  release(); await response; await page.evaluate(() => new Promise(requestAnimationFrame));
  expect(admissions).toBe(0);
  await expect(page.getByText('private-old-name.txt')).toHaveCount(0);
  await expect(page.getByLabel('Choose files to upload')).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Upload', exact: true })).toHaveCount(0);
});

test('late upload content cannot commit after logout', async ({ page }) => {
  await login(page);
  let release!: () => void; let started!: () => void; let commits = 0;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const waiting = new Promise<void>((resolve) => { started = resolve; });
  await page.route('**/uploads/upload-1/content', async (route) => { started(); await gate; await route.fulfill({ json: { upload_id: 'upload-1', mutation_id: 'upload-1', status: 'staged', length: 3, sha256: '0'.repeat(64), published: false } }).catch(() => {}); });
  await page.route('**/uploads/upload-1/commit', async (route) => { commits++; await route.fallback(); });
  await page.getByLabel('Choose files to upload').setInputFiles({ name: 'old-content.txt', mimeType: 'text/plain', buffer: Buffer.from('old') });
  await waiting;
  await signOut(page);
  await expect(page.getByRole('heading', { name: 'Sign in to Sylux' })).toBeVisible();
  await page.getByLabel('Account name').fill('owner'); await page.getByLabel('Password').fill('mock-password');
  await page.getByRole('button', { name: /sign in/i }).last().click();
  await page.getByRole('navigation', { name: 'Storage', exact: true }).getByRole('button', { name: 'Files', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Files', level: 1 })).toBeVisible();
  release(); await page.evaluate(() => new Promise(requestAnimationFrame));
  expect(commits).toBe(0);
  await expect(page.getByText('old-content.txt')).toHaveCount(0);
  await expect(page.getByLabel('Choose files to upload')).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Upload', exact: true })).toHaveCount(0);
});

test('sign-in submissions are serialized before logout', async ({ page }) => {
  await installBackend(page);
  let release!: () => void; let started!: () => void; let attempts = 0;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const waiting = new Promise<void>((resolve) => { started = resolve; });
  await page.route('**/auth/local', async (route) => { attempts++; started(); await gate; await route.fulfill({ json: { account_id: 'account-1', handle: 'owner', role: 'administrator', csrf_token: 'session-csrf' } }); });
  await page.goto('/#files/root-1'); await page.getByLabel('Account name').fill('owner'); await page.getByLabel('Password').fill('mock-password');
  await page.getByRole('button', { name: /sign in/i }).last().click(); await waiting;
  await expect(page.getByRole('button', { name: 'Signing in…', exact: true })).toBeDisabled();
  await page.locator('form').first().evaluate((form: HTMLFormElement) => form.requestSubmit());
  release(); await expect(page.getByRole('button', { name: 'Account', exact: true })).toBeVisible();
  expect(attempts).toBe(1);
  await signOut(page);
  await expect(page.getByRole('heading', { name: 'Sign in to Sylux' })).toBeVisible();
});

test('unresolved upload state is cleared on logout', async ({ page }) => {
  await login(page);
  await page.route('**/uploads/upload-1/content', (route) => route.fulfill({ status: 500 }));
  await page.route('**/uploads/upload-1', (route) => route.fulfill({ status: 503 }));
  await page.getByLabel('Choose files to upload').setInputFiles({ name: 'unresolved-private.txt', mimeType: 'text/plain', buffer: Buffer.from('old') });
  await expect(page.getByText('Upload status needs checking')).toBeVisible();
  await signOut(page);
  await expect(page.getByRole('heading', { name: 'Sign in to Sylux' })).toBeVisible();
  await page.getByLabel('Account name').fill('owner'); await page.getByLabel('Password').fill('mock-password');
  await page.getByRole('button', { name: /sign in/i }).last().click();
  await page.getByRole('navigation', { name: 'Storage', exact: true }).getByRole('button', { name: 'Files', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Files', level: 1 })).toBeVisible();
  await expect(page.getByText('Upload status needs checking')).toHaveCount(0);
  await expect(page.getByText('unresolved-private.txt')).toHaveCount(0);
  await expect(page.getByLabel('Choose files to upload')).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Upload', exact: true })).toHaveCount(0);
});

test('late folder creation cannot change the next session', async ({ page }) => {
  await login(page);
  let release!: () => void; let started!: () => void; let roots = 0;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const waiting = new Promise<void>((resolve) => { started = resolve; });
  await page.route((url) => url.pathname === '/folders/root-1/children', async (route) => {
    if (route.request().method() === 'GET') { roots++; return route.fallback(); }
    started(); await gate; await route.fulfill({ status: 201, json: { id: 'old', parent_id: 'root-1', name: 'old-private-folder', kind: 'folder', etag: 'g1' } });
  });
  await page.getByRole('button', { name: 'New folder', exact: true }).click();
  await page.getByLabel('Folder name', { exact: true }).fill('old-private-folder');
  await page.getByRole('button', { name: 'Create folder' }).click(); await waiting;
  await signOut(page, true);
  await expect(page.getByRole('heading', { name: 'Sign in to Sylux' })).toBeVisible();
  await page.getByLabel('Account name').fill('owner'); await page.getByLabel('Password').fill('mock-password');
  await page.getByRole('button', { name: /sign in/i }).last().click();
  await expect(page.getByRole('heading', { name: 'Files', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'New folder', exact: true }).click();
  await page.getByLabel('Folder name', { exact: true }).fill('new-session-input');
  const response = page.waitForResponse((r) => new URL(r.url()).pathname === '/folders/root-1/children' && r.request().method() === 'POST');
  release(); await response; await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(page.getByLabel('Folder name', { exact: true })).toHaveValue('new-session-input');
  await expect(page.getByText('Folder created.')).toHaveCount(0);
  expect(roots).toBe(1);
});

test('pending logout hides the workspace and prevents new actions', async ({ page }) => {
  await login(page);
  let release!: () => void; let started!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const waiting = new Promise<void>((resolve) => { started = resolve; });
  await page.route('**/auth/logout', async (route) => { started(); await gate; await route.fulfill({ status: 204 }); });
  await signOut(page); await waiting;
  await expect(page.getByRole('status')).toHaveText('Signing out…');
  await expect(page.getByLabel('Folder name', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Choose files to upload')).toHaveCount(0);
  await expect(page.getByLabel('Account name')).toHaveCount(0);
  release();
  await expect(page.getByRole('heading', { name: 'Sign in to Sylux' })).toBeVisible();
  await page.getByLabel('Account name').fill('owner'); await page.getByLabel('Password').fill('mock-password');
  await page.getByRole('button', { name: /sign in/i }).last().click();
  await page.getByRole('navigation', { name: 'Storage', exact: true }).getByRole('button', { name: 'Files', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Files', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'New folder', exact: true }).click();
  await expect(page.getByLabel('Folder name', { exact: true })).toHaveValue('');
  await page.keyboard.press('Escape');
});

test('password change clears trash before the next session', async ({ page }) => {
  await installBackend(page);
  let actor = 'owner';
  await page.route('**/auth/local', (route) => {
    actor = (route.request().postDataJSON() as { handle: string }).handle;
    return route.fulfill({ json: { account_id: actor, handle: actor, role: 'user', csrf_token: 'session-csrf' } });
  });
  await page.route('**/trash?*', (route) => route.fulfill({ json: { items: actor === 'owner' ? [{ id: 'secret', name: 'Private A', kind: 'file', parent_id: 'root-1', etag: 'a', library_name: 'Files', original_path: [] }] : [], next_cursor: null, has_more: false } }));
  await page.goto('/#files/root-1');
  await page.getByLabel('Account name').fill('owner'); await page.getByLabel('Password').fill('mock-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Restore Private A' })).toBeVisible();
  await page.getByRole('button', { name: 'Account', exact: true }).click();
  await page.getByRole('button', { name: 'Change password', exact: true }).click();
  await page.getByLabel('Current password').fill('old long password');
  await page.getByLabel('New password', { exact: true }).fill('new long password');
  await page.getByRole('dialog', { name: 'Change password', exact: true }).getByRole('button', { name: 'Change password', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sign in to Sylux' })).toBeVisible();
  await page.getByLabel('Account name').fill('second'); await page.getByLabel('Password').fill('mock-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: /^Trash is empty!$/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Restore Private A' })).toHaveCount(0);
});

async function signInInstalledBackend(page: import('@playwright/test').Page): Promise<void> {
  await page.goto('/#files/root-1');
  await page.getByLabel('Account name').fill('owner');
  await page.getByLabel('Password').fill('mock-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

test('signed-in root failure offers file retry without reporting a login failure', async ({ page }) => {
  await installBackend(page);
  let attempts = 0;
  await page.route((url) => url.pathname === '/folders/root-1/children', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return ++attempts === 1 ? route.fulfill({ status: 503 }) : route.fallback();
  });
  await signInInstalledBackend(page);
  await expect(page.getByRole('button', { name: 'Log out' })).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('Could not load this folder');
  await expect(page.getByText('Sign-in could not be completed', { exact: false })).toHaveCount(0);
  await page.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(page.locator('.file-row').filter({ hasText: 'Welcome.txt' })).toBeVisible();
  expect(attempts).toBe(2);
});

test('confirmed folder creation survives a failed refresh without encouraging another create', async ({ page }) => {
  await login(page);
  let creates = 0;
  let failNext = true;
  await page.route((url) => url.pathname === '/folders/root-1/children', (route) => {
    if (route.request().method() === 'POST') { creates++; return route.fallback(); }
    if (!failNext) return route.fallback();
    failNext = false;
    return route.fulfill({ status: 503 });
  });
  await page.getByRole('button', { name: 'New folder', exact: true }).click();
  await page.getByLabel('Folder name', { exact: true }).fill('Research');
  await page.getByRole('button', { name: 'Create folder' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Folder created.' })).toContainText('Folder created. Refresh your files to see it.');
  await page.getByRole('button', { name: 'New folder', exact: true }).click();
  await expect(page.getByLabel('Folder name', { exact: true })).toHaveValue('');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Refresh folder' }).click();
  await expect(page.locator('.file-row').filter({ hasText: 'Research' })).toBeVisible();
  expect(creates).toBe(1);
});

test('rename errors retain the name and focus inside the dialog, then cancel restores focus', async ({ page }) => {
  await login(page);
  await page.route('**/entries/file-1', (route) => route.fulfill({ status: 409 }));
  const trigger = page.getByRole('button', { name: 'Options for Welcome.txt', exact: true });
  await trigger.click();
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  await page.getByLabel('New name').fill('Already used.txt');
  await page.getByRole('button', { name: 'Save name' }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('An item already has this name');
  await expect(page.getByLabel('New name')).toHaveValue('Already used.txt');
  await expect(page.getByLabel('New name')).toBeFocused();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(trigger).toBeFocused();
});

test('confirmed rename reports a refresh failure separately and restores focus to the folder', async ({ page }) => {
  await login(page);
  await page.route((url) => url.pathname === '/folders/root-1/children', (route) => route.fulfill({ status: 503 }));
  await page.getByRole('button', { name: 'Options for Welcome.txt', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  await page.getByLabel('New name').fill('Saved name.txt');
  await page.getByRole('button', { name: 'Save name' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('status')).toContainText('Name updated. Refresh your files to see it.');
  await expect(page.getByRole('alert')).toContainText('Could not load this folder');
  await expect(page.getByRole('heading', { name: 'Files', level: 1 })).toBeFocused();
});

for (const resource of ['accounts', 'trash'] as const) {
  test(`${resource} loading and errors do not claim an empty result and offer retry`, async ({ page }) => {
    await login(page);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    await page.route(`**/${resource}${resource === 'trash' ? '?*' : ''}`, async (route) => { await gate; await route.fulfill({ status: 503 }); });
    await page.getByRole('button', { name: resource === 'accounts' ? 'Settings' : 'Trash', exact: true }).click();
    await expect(page.locator('#route-status')).toHaveText(resource === 'accounts' ? 'Opening Settings…' : 'Opening Trash…');
    await expect(page.locator('.files-content')).toHaveAttribute('inert', '');
    await expect(page.getByText(resource === 'accounts' ? 'No accounts to show.' : 'Trash is empty!', { exact: true })).toHaveCount(0);
    release();
    await expect(page.getByRole('alert')).toContainText(resource === 'accounts' ? 'Could not load accounts' : 'Could not load trash');
    await expect(page.getByText(resource === 'accounts' ? 'No accounts to show.' : 'Trash is empty!', { exact: true })).toHaveCount(0);
    await page.unroute(`**/${resource}${resource === 'trash' ? '?*' : ''}`);
    await page.getByRole('button', { name: resource === 'accounts' ? 'Refresh' : 'Refresh trash' }).click();
    if (resource === 'accounts') await expect(page.getByRole('cell', { name: 'Administrator', exact: true })).toBeVisible();
    else await expect(page.getByRole('status').filter({ hasText: /^Trash is empty!$/ })).toBeVisible();
  });
}

test('expired session clears private UI and directs keyboard focus to sign-in', async ({ page }) => {
  await login(page);
  await page.getByRole('button', { name: 'New folder', exact: true }).click();
  await page.getByLabel('Folder name', { exact: true }).fill('Private unsaved name');
  await page.keyboard.press('Escape');
  await page.route((url) => url.pathname === '/folders/root-1/children', (route) => route.fulfill({ status: 401, json: { code: 'unauthorized' } }));
  await page.getByRole('button', { name: 'Refresh folder' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in to Sylux' })).toBeVisible();
  await expect(page.getByRole('status')).toContainText('Your session ended. Sign in again');
  await expect(page.getByLabel('Account name')).toBeFocused();
  await expect(page.getByText('Welcome.txt', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Folder name', { exact: true })).toHaveCount(0);
});

test('an old unauthorized response cannot end the next session', async ({ page }) => {
  await login(page);
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const waiting = new Promise<void>((resolve) => { started = resolve; });
  let attempts = 0;
  await page.route((url) => url.pathname === '/folders/root-1/children', async (route) => {
    if (++attempts !== 1) return route.fallback();
    started(); await gate; await route.fulfill({ status: 401 });
  });
  await page.getByRole('button', { name: 'Refresh folder' }).click(); await waiting;
  await signOut(page);
  await page.getByLabel('Account name').fill('owner'); await page.getByLabel('Password').fill('mock-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('navigation', { name: 'Storage', exact: true }).getByRole('button', { name: 'Files', exact: true }).click();
  await expect(page.locator('.file-row').filter({ hasText: 'Welcome.txt' })).toBeVisible();
  const response = page.waitForResponse((r) => new URL(r.url()).pathname === '/folders/root-1/children' && r.status() === 401);
  release(); await response; await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(page.getByRole('button', { name: 'Log out' })).toBeVisible();
  await expect(page.locator('.file-row').filter({ hasText: 'Welcome.txt' })).toBeVisible();
});

test('wrong current password and rejected upload tickets do not end a valid session', async ({ page }) => {
  await login(page);
  await page.route('**/me/password', (route) => route.fulfill({ status: 401 }));
  await page.getByRole('button', { name: 'Account', exact: true }).click();
  await page.getByRole('button', { name: 'Change password', exact: true }).click();
  await page.getByLabel('Current password').fill('wrong current password');
  await page.getByLabel('New password', { exact: true }).fill('new long password');
  await page.getByRole('dialog', { name: 'Change password', exact: true }).getByRole('button', { name: 'Change password', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Password could not be changed');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Log out' })).toBeVisible();
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await page.route('**/mutation-tickets', (route) => route.fulfill({ status: 401, json: { code: 'invalid_mutation_ticket' } }));
  await page.getByLabel('Choose files to upload').setInputFiles({ name: 'ticket.txt', mimeType: 'text/plain', buffer: Buffer.from('mock fixture') });
  await expect(page.getByRole('region', { name: 'Upload results', exact: true })).toContainText('Upload was not admitted');
  await expect(page.getByRole('button', { name: 'Log out' })).toBeVisible();
});

test('mobile delete failure, cancellation, confirmation and restore keep focus reachable', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  await page.route('**/entries/file-1', (route) => route.fulfill({ status: 412, json: { code: 'stale_etag' } }));
  const trigger = page.getByRole('button', { name: 'Options for Welcome.txt', exact: true });
  await trigger.click();
  await page.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click();
  await page.getByRole('button', { name: 'Move to Trash' }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('This item changed. Refresh the folder before trying again.');
  await page.keyboard.press('Escape'); await expect(trigger).toBeFocused();
  await page.unroute('**/entries/file-1');
  await trigger.click(); await page.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click(); await page.getByRole('button', { name: 'Move to Trash' }).click();
  await expect(page.getByRole('heading', { name: 'Files', level: 1 })).toBeFocused();
  await page.locator('[data-slot=sidebar-trigger]').click();
  await page.getByRole('button', { name: 'Trash', exact: true }).click();
  await page.getByRole('button', { name: 'Restore Welcome.txt' }).click();
  await expect(page.getByRole('heading', { name: 'Trash' })).toBeFocused();
  await expect(page.getByRole('row', { name: 'Welcome.txt', exact: true })).toHaveCount(0);
  await page.locator('[data-slot=sidebar-trigger]').click();
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await expect(page.locator('.file-row').filter({ hasText: 'Welcome.txt' })).toBeVisible();
});

for (const width of [1280, 390]) {
  test(`long filenames, selected upload and completed label fit at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await login(page);
    const longName = `${'long-name-'.repeat(18)}.txt`;
    await page.getByLabel('Choose files to upload').setInputFiles({ name: longName, mimeType: 'text/plain', buffer: Buffer.from('mock fixture') });
    await expect(page.getByRole('region', { name: 'Upload results', exact: true }).getByRole('status')).toHaveText('Uploaded to Files');
    await expect(page.locator('.upload-status')).toHaveCount(0);
    await expect(page.locator('[data-upload-result]')).toHaveCount(0);
    await expect(page.getByRole('row', { name: longName, exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Cancel upload' })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Files', level: 1 })).toHaveCount(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath(`layout-${width}.png`), fullPage: true, animations: 'disabled' });
  });
}

test('expired session during password change is distinguished from a wrong password', async ({ page }) => {
  await login(page);
  await page.route('**/me/password', (route) => route.fulfill({ status: 401 }));
  await page.route((url) => url.pathname === '/me', (route) => route.fulfill({ status: 401 }));
  await page.getByRole('button', { name: 'Account', exact: true }).click();
  await page.getByRole('button', { name: 'Change password', exact: true }).click();
  await page.getByLabel('Current password').fill('old long password');
  await page.getByLabel('New password', { exact: true }).fill('new long password');
  await page.getByRole('dialog', { name: 'Change password', exact: true }).getByRole('button', { name: 'Change password', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sign in to Sylux' })).toBeVisible();
  await expect(page.getByRole('status')).toContainText('Your session ended');
});

test('options menu supports keyboard dismissal and create dialog restores focus', async ({ page }) => {
  await login(page);
  const options = page.getByRole('button', { name: 'Options for Welcome.txt', exact: true });
  await options.focus();
  await page.keyboard.press('Enter');
  const download = page.getByRole('menuitem', { name: 'Download', exact: true });
  await expect(download).toBeFocused();
  await page.keyboard.press('ArrowDown');
  const share = page.getByRole('menuitem', { name: 'Share', exact: true });
  await expect(share).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: 'Rename', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(options).toBeFocused();
  const create = page.getByRole('button', { name: 'New folder', exact: true });
  await create.click();
  await expect(page.getByRole('dialog', { name: 'Create folder', exact: true })).toBeVisible();
  await expect(page.getByLabel('Folder name', { exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(create).toBeFocused();
});

for (const reducedMotion of ['reduce', 'no-preference'] as const) {
  test(`refresh signals pending state with ${reducedMotion} motion`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion });
    await login(page);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/folders/root-1/children*', async route => { await gate; await route.fallback(); });
    const refresh = page.getByRole('button', { name: 'Refresh folder', exact: true });
    await refresh.click();
    await expect(refresh).toBeDisabled();
    await expect(refresh).toHaveAttribute('aria-busy', 'true');
    const icon = refresh.locator('[data-refreshing=true]');
    await expect(icon).toBeVisible();
    if (reducedMotion === 'reduce') await expect(icon).toHaveCSS('animation-name', 'none');
    else await expect(icon).not.toHaveCSS('animation-name', 'none');
    release();
    await expect(refresh).toBeEnabled();
    await expect(refresh).toHaveAttribute('aria-busy', 'false');
  });
}

for (const mode of ['text', 'unsupported', 'error'] as const) {
  test(`filename preview handles ${mode} content and restores focus`, async ({ page }) => {
    await login(page);
    let requests = 0;
    const name = mode === 'unsupported' ? 'Unsafe.html' : 'Welcome.txt';
    if (mode === 'unsupported') {
      await page.route('**/folders/root-1/children*', route => route.fulfill({ json: { items: [{ id: 'file-1', parent_id: 'root-1', name, kind: 'file', size: 13, etag: 'g1' }], next_cursor: null, has_more: false } }));
      await page.getByRole('button', { name: 'Refresh folder' }).click();
    }
    await page.route('**/entries/file-1/content', route => {
      requests++;
      return mode === 'error' ? route.fulfill({ status: 503 }) : route.fulfill({ contentType: 'text/plain', body: '<script>private text</script>' });
    });
    const trigger = page.getByRole('button', { name: `Preview ${name}`, exact: true });
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: `Preview ${name}`, exact: true });
    if (mode === 'text') {
      await expect(dialog.locator('pre')).toHaveText('<script>private text</script>');
      await expect(dialog.locator('script')).toHaveCount(0);
    } else if (mode === 'unsupported') {
      await expect(dialog).toContainText('Preview is not available for this file type');
      expect(requests).toBe(0);
    } else {
      await expect(dialog.getByRole('alert')).toContainText('Could not load this preview');
      await expect(dialog.getByRole('button', { name: 'Retry preview', exact: true })).toBeVisible();
    }
    await expect(dialog.getByRole('button', { name: 'Download file', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
  });
}

test('instance name is saved and survives reload and sign out', async ({ page }) => {
  await login(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Instance', exact: true }).click();
  await expect(page.getByLabel('Instance name')).toHaveValue('Sylux');
  await page.getByLabel('Instance name').fill('North House');
  const saved = page.waitForRequest((request) => new URL(request.url()).pathname === '/instance' && request.method() === 'PATCH');
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  expect((await saved).postDataJSON()).toEqual({ name: 'North House' });
  await expect(page.getByRole('link', { name: 'North House', exact: true })).toBeVisible();
  await signOut(page);
  await expect(page.getByRole('heading', { name: 'Sign in to North House', exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Sign in to North House', exact: true })).toBeVisible();
  await page.getByLabel('Account name').fill('owner');
  await page.getByLabel('Password', { exact: true }).fill('mock-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Instance', exact: true }).click();
  await expect(page.getByLabel('Instance name')).toHaveValue('North House');
});

test('home returns from a nested folder and other screens to Libraries', async ({ page }) => {
  const errors: Error[] = [];
  page.on('pageerror', (error) => errors.push(error));
  await login(page);
  await page.route('**/folders/folder-1/children*', (route) => route.fulfill({ json: { items: [], next_cursor: null, has_more: false } }));
  await page.getByRole('button', { name: 'New folder', exact: true }).click();
  await page.getByLabel('Folder name', { exact: true }).fill('Research');
  await page.getByRole('button', { name: 'Create folder', exact: true }).click();
  await page.getByRole('button', { name: 'Open Research', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Research', exact: true })).toBeVisible();
  const home = page.getByRole('link', { name: 'Sylux', exact: true });
  await home.click();
  await expect(page.getByRole('heading', { name: 'Libraries', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Files', exact: true })).toBeVisible();
  for (const section of ['Trash', 'Account', 'Settings']) {
    await page.getByRole('button', { name: section, exact: true }).click();
    await expect(page.getByRole('heading', { name: section, exact: true })).toBeVisible();
    await expect(page.getByRole('row', { name: 'Welcome.txt', exact: true })).toHaveCount(0);
    await home.click();
    await expect(page.getByRole('heading', { name: 'Libraries', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Files', exact: true })).toBeVisible();
  }
  expect(errors).toEqual([]);
});

test('file options toggle, switch rows, and dismiss from outside or Escape', async ({ page }) => {
  await login(page);
  await page.getByRole('button', { name: 'New folder', exact: true }).click();
  await page.getByLabel('Folder name', { exact: true }).fill('Research');
  await page.getByRole('button', { name: 'Create folder', exact: true }).click();
  const options = page.getByRole('button', { name: 'Options for Welcome.txt', exact: true });
  const folderOptions = page.getByRole('button', { name: 'Options for Research', exact: true });
  await options.click({ timeout: 3000 });
  await expect(page.getByRole('menuitem', { name: 'Rename', exact: true })).toBeVisible();
  await options.click({ timeout: 3000 });
  await expect(page.getByRole('menu')).toHaveCount(0);
  await folderOptions.click({ timeout: 3000 });
  await expect(page.getByRole('menuitem', { name: 'Download', exact: true })).toBeVisible();
  await options.click({ timeout: 3000 });
  await expect(folderOptions).toHaveAttribute('aria-expanded', 'false');
  await expect(options).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('menu')).toHaveCount(1);
  await expect(page.getByRole('menuitem', { name: 'Rename', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Download', exact: true })).toBeVisible();
  await page.getByRole('heading', { name: 'Files', exact: true }).click();
  await expect(page.getByRole('menu')).toHaveCount(0);
  await folderOptions.click({ timeout: 3000 });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(folderOptions).toBeFocused();
});

test('browser history cannot reveal a previous account folder after reload', async ({ page }) => {
  await installBackend(page);
  let actor = 'alice';
  const privateName = 'Alice private medical records';
  await page.route('**/auth/local', (route) => {
    actor = (route.request().postDataJSON() as { handle: string }).handle;
    return route.fulfill({ json: { account_id: actor, handle: actor, role: 'user', csrf_token: 'csrf' } });
  });
  await page.route((url) => url.pathname === '/libraries', (route) => route.fulfill({ json: {
    items: [{ id: `root-${actor}`, name: 'Files', kind: 'folder', parent_id: null, etag: 'root:1' }],
  } }));
  await page.route('**/folders/root-alice/children*', (route) => route.fulfill({ json: { items: [
    { id: 'secret-alice', parent_id: 'root-alice', name: privateName, kind: 'folder', etag: 'secret:1' },
  ], next_cursor: null, has_more: false } }));
  await page.route('**/folders/root-bob/children*', (route) => route.fulfill({ json: { items: [
    { id: 'bob-file', parent_id: 'root-bob', name: 'Bob notes.txt', kind: 'file', size: 1, etag: 'bob:1' },
  ], next_cursor: null, has_more: false } }));
  await page.route('**/folders/secret-alice/path', route => actor === 'alice'
    ? route.fulfill({ json: { items: [
      { id: 'root-alice', name: 'Files', kind: 'folder', parent_id: null, etag: 'root:1' },
      { id: 'secret-alice', parent_id: 'root-alice', name: privateName, kind: 'folder', etag: 'secret:1' },
    ] } })
    : route.fulfill({ status: 404, json: { code: 'not_found' } }));
  await page.route('**/folders/secret-alice/children*', (route) => actor === 'alice'
    ? route.fulfill({ json: { items: [], next_cursor: null, has_more: false } })
    : route.fulfill({ status: 404, json: { code: 'not_found' } }));
  await page.goto('/');
  await page.getByLabel('Account name').fill('alice');
  await page.getByLabel('Password', { exact: true }).fill('alice password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: `Open ${privateName}`, exact: true }).click();
  await expect(page.getByRole('heading', { name: privateName, exact: true })).toBeVisible();
  const state = await page.evaluate(() => JSON.stringify(window.history.state));
  expect(state).not.toContain(privateName);
  expect(state).not.toContain('folderPath');
  await page.getByRole('link', { name: 'Sylux', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Libraries', exact: true })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('heading', { name: privateName, exact: true })).toBeVisible();
  await signOut(page);
  await expect(page.getByRole('heading', { name: 'Sign in to Sylux' })).toBeVisible();
  await expect(page).toHaveURL(/\/$/);
  await page.reload();
  await page.getByLabel('Account name').fill('bob');
  await page.getByLabel('Password', { exact: true }).fill('bob password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('row', { name: 'Bob notes.txt', exact: true })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Libraries', exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Files', exact: true }).click();
  await expect(page.getByRole('row', { name: 'Bob notes.txt', exact: true })).toBeVisible();
  await expect(page.getByText(privateName, { exact: true })).toHaveCount(0);
});


test('sidebar collapses to named icons and preserves navigation', async ({ page }) => {
  await login(page);
  const sidebar = page.locator('[data-slot="sidebar"]').first();
  const button = (name: string) => sidebar.getByRole('button', { name, exact: true });
  const shortcut = button('Files');
  const iconCenter = (name: string) => button(name).locator('svg').evaluate(icon => {
    const { x, width } = icon.getBoundingClientRect();
    return x + width / 2;
  });
  const topLevelIconSpread = async () => {
    const centers = await Promise.all(['Libraries', 'Shared with me', 'Public', 'Trash', 'Settings'].map(iconCenter));
    return Math.max(...centers) - Math.min(...centers);
  };
  const shortcutIndent = async () => (await iconCenter('Files')) - (await iconCenter('Libraries'));
  const storageSpacing = async () => {
    const boxes = await Promise.all(['Libraries', 'Files', 'Shared with me', 'Public', 'Trash'].map(name => button(name).boundingBox()));
    const gaps = boxes.slice(1).map((box, index) => box!.y - boxes[index]!.y - boxes[index]!.height);
    return { min: Math.min(...gaps), spread: Math.max(...gaps) - Math.min(...gaps) };
  };
  expect(await topLevelIconSpread()).toBeLessThan(1);
  expect(await shortcutIndent()).toBeGreaterThan(0);
  expect((await storageSpacing()).min).toBeGreaterThanOrEqual(0);
  expect((await storageSpacing()).spread).toBeLessThan(1);
  const workspace = await page.locator('[data-slot="sidebar-inset"]').boundingBox();
  const footer = await page.locator('footer').boundingBox();
  expect(footer!.x).toBeCloseTo(workspace!.x, 0);
  expect(footer!.width).toBeCloseTo(workspace!.width, 0);
  expect(footer!.y + footer!.height).toBeLessThanOrEqual(page.viewportSize()!.height);

  await page.locator('[data-slot=sidebar-trigger]').click();
  await expect(sidebar).toHaveAttribute('data-state', 'collapsed');
  await expect(page.getByRole('button', { name: 'Files', exact: true })).toHaveAttribute('data-active', 'true');
  await expect(page.locator('.sidebar-brand')).toBeHidden();
  await expect(page.locator('.sidebar-account-role')).toHaveText('Administrator');
  await expect(page.locator('.sidebar-account')).toBeHidden();
  await expect.poll(topLevelIconSpread).toBeLessThan(1);
  await expect.poll(async () => Math.abs(await shortcutIndent())).toBeLessThan(1);
  await expect.poll(async () => (await storageSpacing()).min).toBeGreaterThanOrEqual(0);
  await expect.poll(async () => (await storageSpacing()).spread).toBeLessThan(1);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  const accountRow = await page.locator('.account-row').first().boundingBox();
  expect(accountRow!.width).toBeLessThanOrEqual(680);
  expect(accountRow!.height).toBeLessThanOrEqual(64);

  await page.getByRole('button', { name: 'Account', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Account', exact: true })).toBeVisible();
  await button('Libraries').press('Enter');
  await expect(page.getByRole('heading', { name: 'Libraries', exact: true })).toBeFocused();
  await shortcut.focus();
  await expect(shortcut).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Files', exact: true })).toBeFocused();
  await expect(shortcut).toHaveAttribute('aria-current', 'page');
  const newFolder = page.getByRole('button', { name: 'New folder', exact: true });
  expect((await newFolder.boundingBox())!.height).toBeLessThan(40);
  await page.locator('[data-slot=sidebar-trigger]').focus();
  await page.keyboard.press('Enter');
  await expect(sidebar).toHaveAttribute('data-state', 'expanded');
});

test('mobile sidebar closes after navigation and keeps touch targets usable', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  await login(page);
  expect((await page.getByRole('button', { name: 'New folder', exact: true }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.locator('[data-slot=sidebar-trigger]').click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBeTruthy();
  await page.locator('[data-slot=sidebar-trigger]').click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Sylux', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await context.close();
});


async function createSecondAccount(page: import('@playwright/test').Page): Promise<void> {
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Create account', exact: true });
  await dialog.getByLabel('Account name').fill('second');
  await dialog.getByLabel('Password', { exact: true }).fill('long enough password');
  await dialog.getByLabel('Confirm password', { exact: true }).fill('long enough password');
  await dialog.getByRole('button', { name: 'Create account', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('second', { exact: true })).toBeVisible();
}

test('account authority confirmations cancel, promote, demote and enable with logical focus', async ({ page }) => {
  await login(page);
  await createSecondAccount(page);
  const owner = page.locator('.account-row').filter({ hasText: 'owner' });
  const second = page.locator('.account-row').filter({ hasText: 'second' });
  await expect(owner.getByRole('button', { name: 'Actions for owner' })).toBeVisible();
  const promote = second.getByRole('button', { name: 'Actions for second', exact: true });
  await accountAction(page, 'Make administrator');
  let dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Other accounts’ files stay private.');
  await expect(dialog).toContainText('signs out all their sessions');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(promote).toBeFocused();
  await accountAction(page, 'Make administrator');
  const promotion = page.waitForRequest((request) => request.url().endsWith('/accounts/account-2/role'));
  await dialog.getByRole('button', { name: 'Make administrator', exact: true }).click();
  expect((await promotion).postDataJSON()).toEqual({ role: 'administrator' });
  await expect(second.getByText('Administrator', { exact: true })).toBeVisible();
  await expect(second.getByRole('button', { name: 'Reset password', exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Accounts', exact: true })).toBeFocused();
  await accountAction(page, 'Make user');
  await expect(dialog).toContainText('lose access to account and instance settings');
  await dialog.getByRole('button', { name: 'Make user', exact: true }).click();
  await expect(second.getByText('User', { exact: true })).toBeVisible();
  await accountAction(page, 'Disable');
  await dialog.getByRole('button', { name: 'Disable account', exact: true }).click();
  await expect(second.getByRole('button', { name: 'Disabled', exact: true })).toBeVisible();
  await expect(second.getByRole('button', { name: 'Make administrator', exact: true })).toHaveCount(0);
  const enable = second.getByRole('button', { name: 'Actions for second', exact: true });
  await accountAction(page, 'Enable');
  await expect(dialog).toContainText('current password');
  await expect(dialog).toContainText('Old sessions stay signed out.');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(enable).toBeFocused();
  await accountAction(page, 'Enable');
  await dialog.getByRole('button', { name: 'Enable account', exact: true }).click();
  await expect(second.getByRole('button', { name: 'Active', exact: true })).toBeVisible();
  await expect(second.getByText('User', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Accounts', exact: true })).toBeFocused();
});

for (const action of ['role', 'enable'] as const) {
  test(`account authority ${action} conflict gives recovery and preserves focus`, async ({ page }) => {
    await login(page);
    await createSecondAccount(page);
    if (action === 'enable') {
      await accountAction(page, 'Disable');
      await page.getByRole('dialog').getByRole('button', { name: 'Disable account', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Disabled', exact: true })).toBeVisible();
    }
    await page.route(`**/accounts/account-2/${action}`, (route) => route.fulfill({ status: 409 }));
    const trigger = page.getByRole('button', { name: 'Actions for second', exact: true });
    await accountAction(page, action === 'role' ? 'Make administrator' : 'Enable');
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: action === 'role' ? 'Make administrator' : 'Enable account', exact: true }).click();
    await expect(dialog.getByRole('alert')).toContainText('Cancel, refresh accounts and try again.');
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(trigger).toBeFocused();
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(trigger).toBeVisible();
  });

  for (const failure of [404, 500, 'interrupted'] as const) {
    test(`account authority ${action} ${failure} response keeps recovery usable`, async ({ page }) => {
      await login(page);
      await createSecondAccount(page);
      if (action === 'enable') {
        await accountAction(page, 'Disable');
        await page.getByRole('dialog').getByRole('button', { name: 'Disable account', exact: true }).click();
        await expect(page.getByRole('button', { name: 'Disabled', exact: true })).toBeVisible();
      }
      const path = `/accounts/account-2/${action}`;
      await page.route(`**${path}`, async (route) => {
        if (failure !== 'interrupted') return route.fulfill({ status: failure });
        await page.route('**/accounts', (accountsRoute) => accountsRoute.fulfill({ json: [
          { account_id: 'account-1', handle: 'owner', role: 'administrator', enabled: true },
          { account_id: 'account-2', handle: 'second', role: action === 'role' ? 'administrator' : 'user', enabled: true },
        ] }));
        return route.abort('connectionreset');
      });
      const trigger = page.getByRole('button', { name: 'Actions for second', exact: true });
      await accountAction(page, action === 'role' ? 'Make administrator' : 'Enable');
      const dialog = page.getByRole('dialog');
      const confirm = dialog.getByRole('button', { name: action === 'role' ? 'Make administrator' : 'Enable account', exact: true });
      await confirm.click();
      await expect(dialog.getByRole('alert')).toHaveText(failure === 404
        ? 'This account no longer exists. Cancel and refresh accounts.'
        : 'The result could not be confirmed. Cancel, then refresh accounts before trying again.');
      await expect(confirm).toBeEnabled();
      await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeEnabled();
      await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeEnabled();
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(trigger).toBeFocused();
      await expect(page.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled();
      await page.getByRole('button', { name: 'Refresh', exact: true }).click();
      if (failure === 'interrupted') {
        await trigger.click();
        await expect(page.getByRole('menuitem', { name: action === 'role' ? 'Make user' : 'Make administrator', exact: true })).toBeEnabled();
        await page.keyboard.press('Escape');
      } else {
        await expect(trigger).toBeEnabled();
        await accountAction(page, action === 'role' ? 'Make administrator' : 'Enable');
        await expect(confirm).toBeEnabled();
        await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      }
    });
  }

  test(`late account authority ${action} result cannot change the next session`, async ({ page }) => {
    await login(page);
    await createSecondAccount(page);
    if (action === 'enable') {
      await accountAction(page, 'Disable');
      await page.getByRole('dialog').getByRole('button', { name: 'Disable account', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Disabled', exact: true })).toBeVisible();
    }
    let release!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    await page.route(`**/accounts/account-2/${action}`, async (route) => { started(); await gate; await route.fulfill({ status: 204 }); });
    await accountAction(page, action === 'role' ? 'Make administrator' : 'Enable');
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: action === 'role' ? 'Make administrator' : 'Enable account', exact: true }).click();
    await waiting;
    await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeDisabled();
    await expect(dialog.getByRole('button', { name: 'Updating…', exact: true })).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeVisible();
    await signOut(page, true);
    await expect(page.getByRole('heading', { name: 'Sign in to Sylux' })).toBeVisible();
    await page.getByLabel('Account name').fill('owner');
    await page.getByLabel('Password', { exact: true }).fill('mock-password');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const response = page.waitForResponse((response) => response.url().endsWith(`/accounts/account-2/${action}`));
    release(); await response;
    await page.evaluate(() => new Promise(requestAnimationFrame));
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('status').filter({ hasText: /Role changed|Account enabled/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Create account', exact: true })).toBeEnabled();
  });
}

for (const width of [1280, 390]) {
  for (const theme of ['light', 'dark'] as const) {
    test(`account authority layout ${width} ${theme}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 1000 });
      await page.emulateMedia({ colorScheme: theme });
      await login(page);
      await page.addStyleTag({ content: '*, *::before, *::after { animation-duration: 0s !important; transition-duration: 0s !important; }' });
      await page.route('**/accounts', (route) => route.fulfill({ json: [
        { account_id: 'account-1', handle: 'owner', role: 'administrator', enabled: true },
        { account_id: 'account-2', handle: 'a-long-account-name.with-more-characters', role: 'user', enabled: true },
        { account_id: 'account-3', handle: 'another-administrator', role: 'administrator', enabled: true },
        { account_id: 'account-4', handle: 'disabled-user', role: 'user', enabled: false },
        { account_id: 'account-5', handle: 'disabled-administrator', role: 'administrator', enabled: false },
      ] }));
      if (width === 390) await page.locator('[data-slot=sidebar-trigger]').click();
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await expect(page.locator('[data-slot=sheet-content]')).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled();
      await expect(page.getByText('disabled-administrator', { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: /^Actions for / })).toHaveCount(5);
      expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBeTruthy();
      for (const row of await page.locator('.account-row').all()) {
        const bounds = await row.boundingBox();
        expect(bounds!.x).toBeGreaterThanOrEqual(0);
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
      }
      if (process.env.SYLUX_REVIEW_SCREENSHOTS) {
        await mkdir('../.impeccable/review', { recursive: true });
        await page.screenshot({ path: `../.impeccable/review/syl-35-accounts-${width}-${theme}.png`, fullPage: true, animations: 'disabled' });
      }
      await page.getByRole('button', { name: 'Actions for a-long-account-name.with-more-characters', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Make administrator', exact: true }).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await expect(page.getByRole('dialog')).toHaveCSS('opacity', '1');
      await expect(page.getByRole('dialog')).toContainText('Other accounts’ files stay private.');
      expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBeTruthy();
      if (process.env.SYLUX_REVIEW_SCREENSHOTS) await page.screenshot({ path: `../.impeccable/review/syl-35-role-${width}-${theme}.png`, fullPage: true, animations: 'disabled' });
    });
  }
}

async function accountAction(page: import('@playwright/test').Page, name: string): Promise<void> {
  await page.getByRole('button', { name: 'Actions for second', exact: true }).click();
  await page.getByRole('menuitem', { name, exact: true }).click();
}
