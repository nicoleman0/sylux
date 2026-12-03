import { expect, test, type Page } from '@playwright/test';

const grant = (id: string, handle: string, item: string, location = '', permission = 'read') =>
  ({ id, handle, item, location, root_id: id, permission, permission_version: 1, allow_public_link_writes: false });

async function open(page: Page, options: { failDelete?: boolean; staleDelete?: boolean } = {}) {
  let grants = [
    grant('g1', 'alice', 'Project'),
    grant('g2', 'bob', 'Project', '', 'write'),
    grant('g3', 'alice', 'Notes', 'Field work'),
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
    if (pathname === '/folders/root/children') return json({ items: [], next_cursor: null, has_more: false });
    if (pathname === '/share-links') return json([]);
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
  await page.goto('/#account');
  await page.getByLabel('Account name').fill('owner');
  await page.getByLabel('Password', { exact: true }).fill('long enough password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Shared with accounts' })).toBeVisible();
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
