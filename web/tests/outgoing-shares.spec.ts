import { expect, test, type Page, type Route } from '@playwright/test';

const grant = (id: string, handle: string, item: string, location = '', permission = 'read') =>
  ({ id, handle, item, location, root_id: id, permission, permission_version: 1, allow_public_link_writes: false });

async function open(page: Page, options: { failDelete?: boolean; staleDelete?: boolean; start?: string; loaded?: boolean; failOutgoing?: () => boolean; suspended?: boolean } = {}) {
  let grants = [
    grant('g1', 'alice', 'Project'),
    grant('g2', 'bob', 'Project', '', 'write'),
    { ...grant('g3', 'alice', 'Notes', 'Field work'), suspended: options.suspended },
  ];
  const deletes: string[] = [];
  await page.route('**/*', route => {
    const { pathname } = new URL(route.request().url());
    const method = route.request().method();
    const json = (value: unknown) => route.fulfill({ json: value });
    if (pathname === '/instance') return json({ name: 'Sylux' });
    if (pathname === '/auth/csrf') return json({ csrf_token: 'csrf' });
    if (pathname === '/auth/local') return json({ account_id: 'owner', handle: 'owner', role: 'user', csrf_token: 'csrf' });
    if (pathname === '/libraries' || pathname === '/folders/root/path') return json({ items: [{ id: 'root', parent_id: null, name: 'Files', kind: 'folder', etag: '1' }] });
    if (pathname === '/shared') return json({ items: [] });
    if (pathname === '/folders/root/children') return json({ items: [], next_cursor: null, has_more: false });
    if (pathname === '/share-links') return json([]);
    if (pathname === '/trash') return json({ items: [], next_cursor: null, has_more: false });
    if (pathname === '/sharing/outgoing' && options.failOutgoing?.()) return route.fulfill({ status: 503, json: { code: 'unavailable' } });
    if (pathname === '/sharing/outgoing') return json({ grants, publications: [{ id: 'p1', root_id: 'lib', name: 'Field work' }] });
    if (pathname.startsWith('/direct-grants/') && method === 'DELETE') {
      const id = pathname.split('/')[2];
      deletes.push(id);
      if (options.failDelete) return route.fulfill({ status: 503, json: { code: 'unavailable' } });
      if (options.staleDelete) return route.fulfill({ status: 404, json: { code: 'not_found' } });
      grants = grants.filter(item => item.id !== id);
      return route.fulfill({ status: 204 });
    }
    return route.continue();
  });
  await page.goto(options.start ?? '/#account');
  await page.getByLabel('Account name').fill('owner');
  await page.getByLabel('Password', { exact: true }).fill('long enough password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  if (!options.start) await expect(page.getByRole('heading', { name: 'Shared with accounts' })).toBeVisible();
  if (!options.start && options.loaded !== false) await expect(page.getByRole('list', { name: 'Outgoing shares' })).toBeVisible();
  return deletes;
}

for (const width of [1280, 390]) for (const theme of ['light', 'dark'] as const) {
  test(`revoke one named grant by keyboard ${width} ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    const deletes = await open(page);
    const list = page.getByRole('list', { name: 'Outgoing shares' });
    await expect(list.getByText('alice can view')).toHaveCount(2);
    await expect(list.getByText('bob can edit')).toBeVisible();
    await expect(list.getByText('alice can view · in Field work')).toBeVisible();
    await expect(list.getByText('Listed for all signed-in members', { exact: false })).toBeVisible();
    expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);

    const revoke = page.getByRole('button', { name: "Revoke alice's access to Project" });
    await revoke.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('status').filter({ hasText: "Removed alice's share of Project." })).toBeVisible();
    expect(deletes).toEqual(['g1']);
    await expect(list.getByText('bob can edit')).toBeVisible();
    await expect(list.getByText('alice can view · in Field work')).toBeVisible();
    await expect(page.getByRole('button', { name: "Revoke bob's access to Project" })).toBeFocused();
  });
}

test('an unconfirmed revoke reports uncertainty and keeps the row', async ({ page }) => {
  const deletes = await open(page, { failDelete: true });
  await page.getByRole('button', { name: "Revoke bob's access to Project" }).click();
  await expect(page.getByRole('region', { name: 'Shared with accounts' }).getByRole('alert')).toContainText("Could not confirm that bob's share of Project was removed.");
  expect(deletes).toEqual(['g2']);
  await expect(page.getByRole('button', { name: "Revoke bob's access to Project" })).toBeVisible();
});

test('a share removed elsewhere reports only that share as already removed', async ({ page }) => {
  const deletes = await open(page, { staleDelete: true });
  await page.getByRole('button', { name: "Revoke alice's access to Project" }).click();
  await expect(page.getByRole('region', { name: 'Shared with accounts' }).getByRole('status')).toHaveText("alice's share of Project was already removed.");
  expect(deletes).toEqual(['g1']);
  await expect(page.getByRole('button', { name: "Revoke alice's access to Project" })).toHaveCount(0);
});

function hold(page: Page, path: string, method = 'GET') {
  const held: Route[] = [];
  void page.route(url => url.pathname === path, route => {
    if (route.request().method() !== method) return route.fallback();
    held.push(route);
  });
  return async () => { await expect.poll(() => held.length).toBeGreaterThan(0); return held.shift()!; };
}

test('a stale read during same-Account admission does not restore a confirmed revoke', async ({ page }) => {
  await open(page);
  const list = page.getByRole('list', { name: 'Outgoing shares' });
  const deletion = hold(page, '/direct-grants/g1', 'DELETE');
  await page.getByRole('button', { name: "Revoke alice's access to Project" }).click();
  const remove = await deletion();
  const usage = hold(page, '/me/usage');
  const inventory = hold(page, '/sharing/outgoing');
  await page.getByRole('button', { name: /^Account/ }).click();
  const read = await inventory();
  const storage = await usage();
  await read.fulfill({ json: { grants: [grant('g1', 'alice', 'Project'), grant('g2', 'bob', 'Project', '', 'write')], publications: [] } });
  await remove.fulfill({ status: 204 });
  const status = page.getByRole('status').filter({ hasText: "Removed alice's share of Project." });
  await expect(status).toBeVisible();
  await storage.fulfill({ json: { files_bytes: 4, trash_bytes: 0 } });
  await expect(page.getByRole('heading', { name: 'Account', level: 1 })).toBeFocused();
  await expect(list.getByText('bob can edit')).toBeVisible();
  await expect(page.getByRole('button', { name: "Revoke alice's access to Project" })).toHaveCount(0);
  await expect(status).toBeVisible();
});

test('a failed same-Account refresh keeps the rows and reports that they may be out of date', async ({ page }) => {
  let failures = 1;
  await open(page, { loaded: false, failOutgoing: () => failures-- > 0 });
  const section = page.getByRole('region', { name: 'Shared with accounts' });
  await expect(section.getByRole('alert')).toHaveText('Could not load shares.');
  const retry = section.getByRole('button', { name: 'Try again' });
  await retry.focus();
  await page.keyboard.press('Enter');
  await expect(section.getByText('bob can edit')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Shared with accounts' })).toBeFocused();
  failures = 1;
  await page.getByRole('button', { name: /^Account/ }).click();
  await expect(page.getByRole('heading', { name: 'Account', level: 1 })).toBeFocused();
  await expect(section.getByRole('alert')).toHaveText('Could not refresh shares. This list may be out of date.');
  await expect(section.getByText('bob can edit')).toBeVisible();
  await section.getByRole('button', { name: 'Try again' }).click();
  await expect(section.getByRole('alert')).toHaveCount(0);
});

test('a stalled inventory read lets Account open with its other controls and loads in place', async ({ page }) => {
  await open(page, { start: '/#files/root' });
  await expect(page.getByRole('heading', { name: 'Files', level: 1 })).toBeVisible();
  const inventory = hold(page, '/sharing/outgoing');
  await page.getByRole('button', { name: /^Account/ }).click();
  const read = await inventory();
  await expect(page.locator('#route-status')).toHaveText('Opening Account…');
  await expect(page.getByRole('heading', { name: 'Account', level: 1 })).toBeFocused();
  await expect(page.getByRole('button', { name: 'Shared links' })).toBeEnabled();
  const section = page.getByRole('region', { name: 'Shared with accounts' });
  await expect(section).toHaveAttribute('aria-busy', 'true');
  await expect(section.getByText('Loading shares…')).toBeVisible();
  await read.fulfill({ json: { grants: [grant('g2', 'bob', 'Project', '', 'write')], publications: [] } });
  await expect(section.getByText('bob can edit')).toBeVisible();
  await expect(section).toHaveAttribute('aria-busy', 'false');

  await page.getByRole('button', { name: /^Account/ }).click();
  await expect(page.getByRole('heading', { name: 'Account', level: 1 })).toBeFocused();
  const late = await inventory();
  const canceled = page.waitForEvent('requestfailed', request => new URL(request.url()).pathname === '/sharing/outgoing');
  await page.getByRole('button', { name: 'Trash', exact: true }).focus();
  await page.keyboard.press('Enter');
  await canceled;
  await expect(page.getByRole('heading', { name: 'Trash', level: 1 })).toBeFocused();
  await late.fulfill({ json: { grants: [], publications: [] } }).catch(() => {});
});

test('a retry that settles after the user moves focus leaves focus where the user put it', async ({ page }) => {
  let failures = 1;
  await open(page, { loaded: false, failOutgoing: () => failures-- > 0 });
  const section = page.getByRole('region', { name: 'Shared with accounts' });
  await expect(section.getByRole('alert')).toHaveText('Could not load shares.');
  const inventory = hold(page, '/sharing/outgoing');
  await section.getByRole('button', { name: 'Try again' }).focus();
  await page.keyboard.press('Enter');
  const read = await inventory();
  await expect(section.getByRole('button', { name: 'Loading…' })).toBeFocused();
  await page.keyboard.press('Tab');
  const moved = await page.evaluate(() => document.activeElement?.textContent?.trim());
  expect(moved).toBeTruthy();
  await read.fulfill({ json: { grants: [grant('g2', 'bob', 'Project', '', 'write')], publications: [] } });
  await expect(section.getByText('bob can edit')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Shared with accounts' })).not.toBeFocused();
  expect(await page.evaluate(() => document.activeElement?.textContent?.trim())).toBe(moved);
});

test('an unconfirmed revoke stops checking the list when Account closes', async ({ page }) => {
  await open(page);
  const deletion = hold(page, '/direct-grants/g1', 'DELETE');
  await page.getByRole('button', { name: "Revoke alice's access to Project" }).click();
  const remove = await deletion();
  const trash = hold(page, '/trash');
  await page.getByRole('button', { name: 'Trash', exact: true }).click();
  const listing = await trash();
  const inventory = hold(page, '/sharing/outgoing');
  await remove.fulfill({ status: 503, json: { code: 'unavailable' } });
  const check = await inventory();
  const canceled = page.waitForEvent('requestfailed', request => new URL(request.url()).pathname === '/sharing/outgoing');
  await listing.fulfill({ json: { items: [], next_cursor: null, has_more: false } });
  await expect(page.getByRole('heading', { name: 'Trash', level: 1 })).toBeFocused();
  await canceled;
  await check.fulfill({ json: { grants: [grant('g2', 'bob', 'Project', '', 'write')], publications: [] } }).catch(() => {});

  await page.getByRole('button', { name: /^Account/ }).click();
  await (await inventory()).fulfill({ status: 503, json: { code: 'unavailable' } });
  const section = page.getByRole('region', { name: 'Shared with accounts' });
  await expect(section.getByRole('alert')).toHaveText('Could not refresh shares. This list may be out of date.');
  await expect(page.getByRole('button', { name: "Revoke alice's access to Project" })).toBeVisible();
});

test('a same-Account refresh keeps the retained rows until Account commits', async ({ page }) => {
  await open(page);
  const section = page.getByRole('region', { name: 'Shared with accounts' });
  const usage = hold(page, '/me/usage');
  const inventory = hold(page, '/sharing/outgoing');
  await page.getByRole('button', { name: /^Account/ }).click();
  const storage = await usage();
  const read = await inventory();
  const response = page.waitForResponse(item => new URL(item.url()).pathname === '/sharing/outgoing');
  await read.fulfill({ json: { grants: [grant('g9', 'carol', 'After refresh')], publications: [] } });
  await response;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(section.getByText('bob can edit')).toBeVisible();
  await expect(section.getByText('After refresh')).toHaveCount(0);
  await expect(section).toHaveAttribute('aria-busy', 'false');
  await storage.fulfill({ json: { files_bytes: 4, trash_bytes: 0 } });
  await expect(page.getByRole('heading', { name: 'Account', level: 1 })).toBeFocused();
  await expect(section.getByText('After refresh')).toBeVisible();
  await expect(section.getByText('bob can edit')).toHaveCount(0);
});

test('a revoke that settles after the user moves focus leaves focus where the user put it', async ({ page }) => {
  await open(page);
  const deletion = hold(page, '/direct-grants/g1', 'DELETE');
  await page.getByRole('button', { name: "Revoke alice's access to Project" }).focus();
  await page.keyboard.press('Enter');
  const remove = await deletion();
  await page.getByRole('button', { name: 'Shared links' }).focus();
  await remove.fulfill({ status: 204 });
  await expect(page.getByRole('status').filter({ hasText: "Removed alice's share of Project." })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Shared links' })).toBeFocused();
});

test('a revoke check during same-Account admission waits for Account to commit', async ({ page }) => {
  await open(page);
  const section = page.getByRole('region', { name: 'Shared with accounts' });
  const deletion = hold(page, '/direct-grants/g1', 'DELETE');
  await page.getByRole('button', { name: "Revoke alice's access to Project" }).click();
  const remove = await deletion();
  const usage = hold(page, '/me/usage');
  const inventory = hold(page, '/sharing/outgoing');
  await page.getByRole('button', { name: /^Account/ }).click();
  const storage = await usage();
  const route = await inventory();
  await expect(page.locator('.account-content')).toHaveAttribute('inert', '');
  await remove.fulfill({ status: 503, json: { code: 'unavailable' } });
  const check = await inventory();
  await route.fulfill({ json: { grants: [], publications: [] } }).catch(() => {});
  const response = page.waitForResponse(item => new URL(item.url()).pathname === '/sharing/outgoing');
  await check.fulfill({ json: { grants: [grant('g1', 'alice', 'Project'), grant('g4', 'dave', 'Concurrent Notes')], publications: [] } });
  await response;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(section.getByText('Concurrent Notes')).toHaveCount(0);
  await expect(section.getByText('alice can view · in Field work')).toBeVisible();
  await expect(section.getByText('bob can edit')).toBeVisible();
  await storage.fulfill({ json: { files_bytes: 4, trash_bytes: 0 } });
  await expect(page.getByRole('heading', { name: 'Account', level: 1 })).toBeFocused();
  await expect(section.getByText('Concurrent Notes')).toBeVisible();
  await expect(section.getByText('bob can edit')).toHaveCount(0);
  await expect(page.getByRole('button', { name: "Revoke alice's access to Project" })).toBeVisible();
  await expect(section.getByRole('alert')).toContainText("Could not confirm that alice's share of Project was removed.");
  await expect(section).toHaveAttribute('aria-busy', 'false');
});

test('a retry during same-Account admission stays loading until Account commits', async ({ page }) => {
  let failures = 1;
  await open(page, { loaded: false, failOutgoing: () => failures-- > 0 });
  const section = page.getByRole('region', { name: 'Shared with accounts' });
  await expect(section.getByRole('alert')).toHaveText('Could not load shares.');
  const inventory = hold(page, '/sharing/outgoing');
  await section.getByRole('button', { name: 'Try again' }).click();
  const retried = await inventory();
  const usage = hold(page, '/me/usage');
  await page.getByRole('button', { name: /^Account/ }).click();
  const storage = await usage();
  const route = await inventory();
  await retried.fulfill({ json: { grants: [], publications: [] } }).catch(() => {});
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(section.getByRole('button', { name: 'Loading…' })).toBeVisible();
  await route.fulfill({ json: { grants: [grant('g2', 'bob', 'Project', '', 'write')], publications: [] } });
  await storage.fulfill({ json: { files_bytes: 4, trash_bytes: 0 } });
  await expect(page.getByRole('heading', { name: 'Account', level: 1 })).toBeFocused();
  await expect(section.getByText('bob can edit')).toBeVisible();
  await expect(section.getByRole('button', { name: /Loading…|Try again/ })).toHaveCount(0);
});

test('a revoke check held by a canceled Account route gives way to the next Account route', async ({ page }) => {
  await open(page);
  const section = page.getByRole('region', { name: 'Shared with accounts' });
  const deletion = hold(page, '/direct-grants/g1', 'DELETE');
  await page.getByRole('button', { name: "Revoke alice's access to Project" }).click();
  const remove = await deletion();
  const usage = hold(page, '/me/usage');
  const inventory = hold(page, '/sharing/outgoing');
  await page.getByRole('button', { name: /^Account/ }).click();
  await usage();
  const first = await inventory();
  await remove.fulfill({ status: 503, json: { code: 'unavailable' } });
  const check = await inventory();
  await first.fulfill({ json: { grants: [], publications: [] } }).catch(() => {});
  await check.fulfill({ json: { grants: [grant('g4', 'dave', 'Concurrent Notes')], publications: [] } });
  const trash = hold(page, '/trash');
  await page.getByRole('button', { name: 'Trash', exact: true }).click();
  const listing = await trash();
  await page.getByRole('button', { name: /^Account/ }).click();
  const storage = await usage();
  const second = await inventory();
  await second.fulfill({ json: { grants: [grant('g1', 'alice', 'Project'), grant('g5', 'erin', 'Latest')], publications: [] } });
  await storage.fulfill({ json: { files_bytes: 4, trash_bytes: 0 } });
  await expect(page.getByRole('heading', { name: 'Account', level: 1 })).toBeFocused();
  await expect(section.getByText('Latest')).toBeVisible();
  await expect(section.getByText('Concurrent Notes')).toHaveCount(0);
  await expect(section).toHaveAttribute('aria-busy', 'false');
  await expect(section.getByRole('alert')).toContainText("Could not confirm that alice's share of Project was removed.");
  await page.getByRole('button', { name: "Revoke alice's access to Project" }).click();
  await (await deletion()).fulfill({ status: 204 });
  await expect(section.getByRole('status')).toHaveText("Removed alice's share of Project.");
  await expect(section.getByText('Latest')).toBeVisible();
  await listing.fulfill({ json: { items: [], next_cursor: null, has_more: false } }).catch(() => {});
});

 test('suspended file access remains visible and can be revoked', async ({ page }) => {
  const deletes = await open(page, { suspended: true });
  const list = page.getByRole('list', { name: 'Outgoing shares' });
  await expect(list.getByText('Access suspended', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: "Revoke alice's access to Notes" }).click();
  expect(deletes).toEqual(['g3']);
  await expect(list.getByText('Access suspended', { exact: false })).toHaveCount(0);
});
