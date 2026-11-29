import { expect, test } from '@playwright/test';

const root = { id: 'root', parent_id: null, name: 'Files', kind: 'folder', etag: 'root:1' };
const folder = { id: 'project', parent_id: 'root', name: 'Project', kind: 'folder', etag: 'project:1' };

for (const scenario of [
  { outcome: 'network', observed: 'absent', width: 390, colorScheme: 'dark' },
  { outcome: 'missing', observed: 'absent', width: 1280, colorScheme: 'light' },
  { outcome: 'unavailable', observed: 'present', width: 1280, colorScheme: 'light' },
  { outcome: 'unavailable', observed: 'unknown', width: 390, colorScheme: 'dark' },
] as const) {
  test(`direct revoke observes ${scenario.observed} access after a failed response (${scenario.outcome})`, async ({ page }) => {
    await page.setViewportSize({ width: scenario.width, height: 750 });
    await page.emulateMedia({ colorScheme: scenario.colorScheme });

    const grant = { id: 'grant', handle: 'member' };
    const unaffected = { id: 'unaffected', handle: 'colleague' };
    let reads = 0;
    let deletes = 0;
    let refreshFails = scenario.observed === 'unknown';
    await page.route('**/*', route => {
      const { pathname } = new URL(route.request().url());
      const json = (value: unknown, status = 200) => route.fulfill({ status, json: value });
      if (pathname === '/instance') return json({ name: 'Sylux' });
      if (pathname === '/auth/csrf') return json({ csrf_token: 'csrf' });
      if (pathname === '/auth/local') return json({ account_id: 'owner', handle: 'owner', role: 'user', csrf_token: 'csrf' });
      if (pathname === '/libraries') return json({ items: [root] });
      if (pathname === '/folders/root/path') return json({ items: [root] });
      if (pathname === '/folders/root/children') {
        return json({ root, items: [folder], next_cursor: null, has_more: false });
      }
      if (pathname === '/entries/project/direct-grants' && route.request().method() === 'GET') {
        reads++;
        if (deletes && refreshFails) return json({ code: 'unavailable' }, 503);
        const removed = deletes && scenario.observed === 'absent';
        return json({ items: removed ? [unaffected] : [grant, unaffected] });
      }
      if (pathname === '/direct-grants/grant' && route.request().method() === 'DELETE') {
        deletes++;
        if (scenario.outcome === 'network') return route.abort('connectionreset');
        if (scenario.outcome === 'missing') return json({ code: 'not_found' }, 404);
        return json({ code: 'unavailable' }, 503);
      }
      return route.continue();
    });

    await page.goto('/#files/root');
    await page.getByLabel('Account name').fill('owner');
    await page.getByLabel('Password', { exact: true }).fill('password');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('button', { name: 'Options for Project' }).press('Enter');
    await page.getByRole('menuitem', { name: 'Share', exact: true }).press('Enter');

    const dialog = page.getByRole('dialog', { name: 'Share Project' });
    const revoke = dialog.getByRole('button', { name: 'Revoke access for member' });
    await revoke.press('Enter');
    if (scenario.observed === 'unknown') {
      await expect(dialog.getByRole('alert')).toHaveText('Could not confirm revocation. Refresh access before trying again.');
      await expect(revoke).toHaveCount(0);
      const refresh = dialog.getByRole('button', { name: 'Refresh access' });
      await expect(refresh).toBeFocused();
      refreshFails = false;
      await refresh.press('Enter');
      await expect(revoke).toBeEnabled();
      await expect(dialog.getByRole('alert')).toHaveCount(0);
    } else if (scenario.observed === 'absent') {
      await expect(dialog.getByRole('status')).toHaveText('member has no direct access to this folder.');
      await expect(revoke).toHaveCount(0);
      await expect(dialog.getByLabel('Account name')).toBeFocused();
    } else {
      await expect(dialog.getByRole('status')).toHaveText('member still has direct access to this folder.');
      await expect(revoke).toBeEnabled();
      await expect(revoke).toBeFocused();
    }
    await expect(dialog.getByRole('button', { name: 'Revoke access for colleague' })).toBeEnabled();
    expect(reads).toBe(scenario.observed === 'unknown' ? 3 : 2);
    expect(deletes).toBe(1);
  });
}

test('recipient lookup recovers from failure and ignores older results', async ({ page }) => {
  let releaseOlder!: () => void;
  const olderHeld = new Promise<void>(resolve => { releaseOlder = resolve; });
  let newerReads = 0;
  let writes = 0;
  await page.route('**/*', async route => {
    const { pathname, searchParams } = new URL(route.request().url());
    const json = (value: unknown, status = 200) => route.fulfill({ status, json: value });
    if (pathname === '/instance') return json({ name: 'Sylux' });
    if (pathname === '/auth/csrf') return json({ csrf_token: 'csrf' });
    if (pathname === '/auth/local') return json({ account_id: 'owner', handle: 'owner', role: 'user', csrf_token: 'csrf' });
    if (pathname === '/libraries') return json({ items: [root] });
    if (pathname === '/folders/root/path') return json({ items: [root] });
    if (pathname === '/folders/root/children') {
      return json({ root, items: [folder], next_cursor: null, has_more: false });
    }
    if (pathname === '/entries/project/direct-grants') {
      if (route.request().method() === 'POST') {
        writes++;
        expect(route.request().postDataJSON()).toEqual({ handle: 'newer-account' });
        return json({ code: 'not_found' }, 404);
      }
      switch (searchParams.get('q')) {
        case 'old':
          await olderHeld;
          return json({ items: ['older-account'] });
        case 'new':
          if (++newerReads === 1) return json({ code: 'unavailable' }, 503);
          return json({ items: ['newer-account'] });
        default:
          return json({ items: [] });
      }
    }
    return route.continue();
  });

  await page.goto('/');
  await page.getByLabel('Account name').fill('owner');
  await page.getByLabel('Password', { exact: true }).fill('password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Libraries', level: 1 })).toBeFocused();
  const storage = page.getByRole('navigation', { name: 'Storage', exact: true });
  await expect(storage.getByRole('button', { name: 'Shared with me', exact: true })).toBeVisible();
  await expect(storage.getByRole('button', { name: 'Shared with all', exact: true })).toBeVisible();
  await storage.getByRole('button', { name: 'Files', exact: true }).press('Enter');
  await expect(page).toHaveURL(/#files\/root$/);
  await expect(page.getByRole('heading', { name: 'Files', level: 1 })).toBeFocused();
  await page.getByRole('button', { name: 'Options for Project' }).click();
  await page.getByRole('menuitem', { name: 'Share', exact: true }).click();

  const dialog = page.getByRole('dialog', { name: 'Share Project' });
  const input = dialog.getByLabel('Account name');
  const share = dialog.getByRole('button', { name: 'Share', exact: true });
  const oldRequest = page.waitForRequest(request => new URL(request.url()).searchParams.get('q') === 'old');
  await input.fill('old');
  await oldRequest;
  try {
    await expect(dialog.getByText('Looking up accounts…')).toBeVisible();
    await input.fill('new');
    await expect(dialog.getByText('Could not look up accounts.')).toBeVisible();
    await expect(share).toBeDisabled();
    await dialog.getByRole('button', { name: 'Retry lookup' }).click();
    const suggestion = dialog.getByRole('button', { name: 'newer-account', exact: true });
    await expect(suggestion).toBeVisible();
    releaseOlder();
    await suggestion.click();
    expect(writes).toBe(0);
    await share.click();
    await expect(dialog.getByRole('alert')).toHaveText('Could not share. The account or folder may no longer be available.');
    await expect(dialog.getByText('No matching accounts.')).toBeVisible();
    await expect(share).toBeDisabled();
    await expect(dialog.getByRole('button', { name: 'older-account' })).toHaveCount(0);
    expect(writes).toBe(1);
  } finally {
    releaseOlder();
  }
});
