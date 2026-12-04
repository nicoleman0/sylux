import { expect, test } from '@playwright/test';
import { mockPrivateLibraries, signInLibraryOwner } from './fixtures/private-libraries';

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

    const read = { permission: 'read', allow_public_link_writes: false, permission_version: 1 };
    const grant = { ...read, id: 'grant', handle: 'member' };
    const unaffected = { ...read, id: 'unaffected', handle: 'colleague' };
    let reads = 0;
    let deletes = 0;
    let refreshFails = scenario.observed === 'unknown';
    await page.route('**/*', route => {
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
        expect(route.request().method()).toBe('GET');
        if (searchParams.get('q') === 'new-reader') return json({ items: ['new-reader'] });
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
    if (scenario.observed === 'unknown') {
      await dialog.getByRole('combobox', { name: 'Account name' }).fill('new-reader');
      await dialog.getByRole('option', { name: 'new-reader', exact: true }).click();
    }
    await revoke.press('Enter');
    if (scenario.observed === 'unknown') {
      await expect(dialog.getByRole('alert')).toHaveText('Could not confirm revocation. Refresh access before trying again.');
      await expect(revoke).toHaveCount(0);
      await expect(dialog.getByRole('heading', { name: 'Unsubmitted selections' })).toBeVisible();
      await expect(dialog.getByRole('list', { name: 'Unsubmitted selections' })).toHaveText('new-reader');
      await expect(dialog.getByRole('list', { name: 'Unresolved shares' })).toHaveCount(0);
      const refresh = dialog.getByRole('button', { name: 'Refresh access' });
      await expect(refresh).toBeFocused();
      refreshFails = false;
      await refresh.press('Enter');
      await expect(revoke).toBeEnabled();
      await expect(dialog.getByRole('button', { name: 'Remove new-reader' })).toBeVisible();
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
  await expect(page.getByRole('heading', { name: 'Files', level: 1 })).toBeFocused();
  const storage = page.getByRole('navigation', { name: 'Storage', exact: true });
  await expect(storage.getByRole('button', { name: 'Shared with me', exact: true })).toBeVisible();
  await expect(storage.getByRole('button', { name: 'Public', exact: true })).toBeVisible();
  await expect(page).toHaveURL(/#files\/root$/);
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
    const suggestion = dialog.getByRole('option', { name: 'newer-account', exact: true });
    await expect(suggestion).toBeVisible();
    releaseOlder();
    await suggestion.click();
    await expect(input).toHaveValue('');
    expect(writes).toBe(0);
    await share.click();
    await expect(dialog.getByRole('list', { name: 'Selected accounts' })).toContainText('Share failed. Account or folder unavailable.');
    await expect(share).toBeEnabled();
    await expect(dialog.getByRole('option', { name: 'older-account' })).toHaveCount(0);
    expect(writes).toBe(1);
  } finally {
    releaseOlder();
  }
});

for (const [width, scheme] of [[1280, 'light'], [1280, 'dark'], [390, 'light'], [390, 'dark']] as const) {
  test(`stages library recipients and retries only failed grants at ${width}px in ${scheme}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 750 });
    await page.emulateMedia({ colorScheme: scheme });
    const access = [{ id: 'reader', handle: 'reader', permission: 'read', permission_version: 1, allow_public_link_writes: false }];
    const writes: { handle: string; permission: string; allow_public_link_writes: boolean }[] = [];
    const firstWrite = Promise.withResolvers<void>();
    let failRefresh = true;
    let firstMixedAttempt = true;

    await mockPrivateLibraries(page);
    await page.route('**/entries/field-work/direct-grants*', async route => {
      const { searchParams } = new URL(route.request().url());
      const json = (value: unknown, status = 200) => route.fulfill({ status, json: value });
      if (route.request().method() === 'GET') {
        const query = searchParams.get('q');
        if (query) {
          const items = ['alex', 'alexis', 'blair', 'casey', 'drew', 'ellie'].filter(handle => handle.includes(query));
          // Return a duplicate eligible match and previously staged matches to exercise filtering.
          return json({ items: [...items, ...items] });
        }
        if (writes.length && failRefresh) return json({ code: 'unavailable' }, 503);
        return json({ items: access, publication_id: null });
      }
      const { handle, permission = 'read', allow_public_link_writes = false } = route.request().postDataJSON();
      writes.push({ handle, permission, allow_public_link_writes });
      if (handle === 'alex') await firstWrite.promise;
      if (firstMixedAttempt && handle === 'casey') return json({ code: 'not_found' }, 404);
      if (firstMixedAttempt && handle === 'ellie') {
        firstMixedAttempt = false;
        return route.abort('connectionreset');
      }
      const grant = { id: handle, handle, permission, permission_version: 1, allow_public_link_writes };
      access.push(grant);
      if (handle === 'drew') return route.abort('connectionreset');
      return json(grant);
    });

    await page.goto('/#libraries');
    await signInLibraryOwner(page);
    await page.getByRole('button', { name: 'Share Field work', exact: true }).press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Share Field work' });
    const input = dialog.getByRole('combobox', { name: 'Account name' });
    const staged = dialog.getByRole('list', { name: 'Selected accounts' });
    const share = dialog.getByRole('button', { name: 'Share', exact: true });
    const permission = dialog.getByLabel('Permission');
    const allowWrite = dialog.getByRole('button', { name: 'Allow write for reader' });
    const revoke = dialog.getByRole('button', { name: 'Revoke access for reader' });
    const option = (name: string) => dialog.getByRole('option', { name, exact: true });
    const pick = async (handle: string) => {
      await input.fill(handle);
      await option(handle).click();
      await expect(input).toHaveValue('');
    };

    await expect(dialog.getByText('This library is unpublished.')).toHaveCount(0);
    await input.fill('ale');
    await expect(option('alex')).toHaveCount(1);
    await input.press('ArrowDown');
    if (await option('alex').getAttribute('data-highlighted') === null) await input.press('ArrowUp');
    await expect(input).toHaveAttribute('aria-activedescendant', (await option('alex').getAttribute('id'))!);
    await input.press('Enter');
    await expect(input).toHaveValue('');
    await expect(input).toBeFocused();
    await input.fill('alex');
    await expect(option('alexis')).toBeVisible();
    await expect(option('alex')).toHaveCount(0);
    await expect(dialog.getByText(/accounts? shown/)).toHaveCount(0);
    if (width === 390 && scheme === 'dark') {
      await input.press('ArrowDown');
      await dialog.screenshot({ path: info.outputPath('picker-390-dark.png'), animations: 'disabled' });
    }
    await page.keyboard.press('Escape');
    await expect(option('alexis')).toHaveCount(0);
    await expect(dialog).toBeVisible();

    await pick('blair');
    const remove = staged.getByRole('button', { name: 'Remove blair' });
    await remove.press('Enter');
    await expect(remove).toHaveCount(0);
    await expect(input).toBeFocused();
    await pick('casey');
    await pick('drew');
    await pick('ellie');
    await expect(staged.getByRole('listitem')).toHaveCount(4);
    await expect(page.locator('html')).toHaveCSS('color-scheme', scheme);
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);

    await expect(permission).toHaveValue('read');
    await permission.selectOption('write');
    const publicOption = dialog.getByRole('checkbox', { name: 'Allow contributions to folders with public links' });
    await expect(publicOption).not.toBeChecked();
    await expect(publicOption).toHaveAccessibleDescription(/Anyone with a public link/);
    await permission.press('Tab');
    await expect(publicOption).toBeFocused();
    await publicOption.press('Space');

    // The destructive button uses the shared role and still shows keyboard focus.
    await share.press('Tab');
    await expect(allowWrite).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('button', { name: 'Copy link for reader' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(revoke).toBeFocused();
    await expect(revoke).toHaveText('Revoke');
    await expect(revoke).toHaveClass(/\btext-destructive\b/);
    await expect(revoke).toHaveCSS('outline-style', 'solid');
    expect(await revoke.evaluate(button => {
      const { outlineWidth, outlineOffset } = getComputedStyle(button);
      const list = button.closest('ul')!;
      return list.getBoundingClientRect().right - button.getBoundingClientRect().right
        >= parseFloat(outlineWidth) + parseFloat(outlineOffset);
    })).toBe(true);
    await dialog.screenshot({ path: info.outputPath(`staged-${width}-${scheme}.png`), animations: 'disabled' });

    expect(writes).toEqual([]);
    await share.press('Enter');
    try {
      const pending = dialog.getByRole('button', { name: 'Sharing…' });
      await expect(pending).toHaveAttribute('aria-busy', 'true');
      await expect(pending).toBeDisabled();
      await expect(pending).toBeFocused();
      await page.keyboard.press('Enter');
      await page.keyboard.press('Escape');
      await expect(dialog).toBeVisible();
      await expect.poll(() => writes).toEqual([{ handle: 'alex', permission: 'write', allow_public_link_writes: true }]);
    } finally {
      firstWrite.resolve();
    }

    await expect(dialog.getByText('Shared with 1 account.')).toBeVisible();
    const unresolved = dialog.getByRole('list', { name: 'Unresolved shares' });
    await expect(dialog.getByRole('heading', { name: 'Unresolved shares' })).toBeVisible();
    await expect(dialog.getByRole('list', { name: 'Unsubmitted selections' })).toHaveCount(0);
    await expect(unresolved).toContainText('casey Share failed');
    await expect(unresolved).toContainText('drew Share unconfirmed');
    await expect(unresolved).toContainText('ellie Share unconfirmed');
    const refresh = dialog.getByRole('button', { name: 'Refresh access' });
    await expect(refresh).toBeFocused();
    await dialog.getByRole('button', { name: 'Signed-in members', exact: true }).press('Enter');
    await expect.soft(dialog.getByText('Shared with 1 account.', { exact: true })).toHaveCount(0);
    await expect.soft(dialog.getByText('Could not confirm some shares.', { exact: false })).toHaveCount(0);
    await expect(dialog.getByRole('heading', { name: 'Unresolved shares' })).toHaveCount(0);
    await expect(refresh).toBeEnabled();
    await refresh.press('Enter');
    await expect(dialog.getByRole('alert')).toHaveText('Could not load access. Try again.');
    await dialog.getByRole('button', { name: 'Named accounts', exact: true }).press('Enter');
    await expect(dialog.getByRole('alert')).toHaveText('Could not load access. Try again.');
    await expect(unresolved.getByRole('listitem')).toHaveCount(3);
    if (width === 390 && scheme === 'light') {
      await dialog.screenshot({ path: info.outputPath('mixed-390-light.png'), animations: 'disabled' });
    }
    await refresh.press('Enter');
    await expect(dialog.getByRole('alert')).toHaveText('Could not load access. Try again.');
    await expect(unresolved.getByRole('listitem')).toHaveCount(3);
    expect(writes).toEqual(['alex', 'casey', 'drew', 'ellie'].map(handle => ({ handle, permission: 'write', allow_public_link_writes: true })));
    failRefresh = false;
    await refresh.press('Enter');
    await expect(input).toBeFocused();
    await expect(dialog.getByText('Direct access confirmed for 1 account.')).toBeVisible();
    await expect(staged.getByRole('listitem')).toHaveCount(2);
    await expect(staged).toContainText('casey');
    await expect(staged.getByRole('listitem').filter({ hasText: 'ellie' }))
      .toContainText('No direct access when checked. You can retry.');
    await expect(staged.getByRole('listitem').filter({ hasText: 'casey' }))
      .toContainText('Share failed. Account or folder unavailable.');
    expect(writes).toEqual(['alex', 'casey', 'drew', 'ellie'].map(handle => ({ handle, permission: 'write', allow_public_link_writes: true })));
    if (width === 390 && scheme === 'light') {
      await dialog.screenshot({ path: info.outputPath('retry-390-light.png'), animations: 'disabled' });
    }
    await expect(permission).toHaveValue('read');
    await expect(staged.getByText('Requested permission: Write with public contributions', { exact: true })).toHaveCount(2);
    await pick('blair');
    await share.press('Enter');
    await expect(dialog.getByText('Shared with 3 accounts.')).toBeVisible();
    await expect(staged).toHaveCount(0);
    await expect(dialog.getByRole('list', { name: 'Accounts with direct access' }).getByRole('listitem')).toHaveCount(6);
    expect(writes).toEqual([
      ...['alex', 'casey', 'drew', 'ellie', 'casey', 'ellie'].map(handle => ({ handle, permission: 'write', allow_public_link_writes: true })),
      { handle: 'blair', permission: 'read', allow_public_link_writes: false },
    ]);
  });
}

test.describe('touch recipient picker', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 750 } });

  test('finds an exact account beyond a fully staged page and keeps Remove touch-sized', async ({ page }, info) => {
    const handles = Array.from({ length: 14 }, (_, index) => `user${String(index + 1).padStart(2, '0')}`);
    await mockPrivateLibraries(page);
    await page.route('**/entries/field-work/direct-grants*', route => {
      expect(route.request().method()).toBe('GET');
      const query = new URL(route.request().url()).searchParams.get('q');
      if (!query) return route.fulfill({ json: { items: [], publication_id: null } });
      const items = handles.filter(handle => handle.includes(query))
        .sort((a, b) => Number(b === query) - Number(a === query) || a.localeCompare(b))
        .slice(0, 10);
      return route.fulfill({ json: { items } });
    });
    await page.goto('/#libraries');
    await signInLibraryOwner(page);
    await page.getByRole('button', { name: 'Share Field work', exact: true }).tap();
    const dialog = page.getByRole('dialog', { name: 'Share Field work' });
    const input = dialog.getByRole('combobox', { name: 'Account name' });
    const staged = dialog.getByRole('list', { name: 'Selected accounts' });
    for (const handle of handles.slice(0, 10)) {
      await input.fill(handle);
      await dialog.getByRole('option', { name: handle, exact: true }).tap();
    }

    await input.fill('user');
    await expect(dialog.getByRole('status').filter({ hasText: 'No new accounts in these results. Try a more specific search.' })).toBeVisible();
    await expect(dialog.getByRole('listbox', { name: 'Matching accounts' })).toHaveCount(0);
    await input.fill('nobody');
    await expect(dialog.getByRole('status').filter({ hasText: 'No matching accounts.' })).toBeVisible();
    await input.fill('user11');
    await dialog.getByRole('option', { name: 'user11', exact: true }).tap();
    await expect(staged.getByRole('listitem')).toHaveText(handles.slice(0, 11));

    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    const sizes = await staged.getByRole('button', { name: /^Remove / }).evaluateAll(buttons =>
      buttons.map(button => {
        const { width, height } = button.getBoundingClientRect();
        return { width, height };
      }));
    await info.attach('remove-touch-bounds', { body: JSON.stringify(sizes), contentType: 'application/json' });
    expect(sizes).toHaveLength(11);
    for (const { width, height } of sizes) {
      expect(width).toBeGreaterThanOrEqual(44);
      expect(height).toBeGreaterThanOrEqual(44);
    }
    const remove = staged.getByRole('button', { name: 'Remove user11', exact: true });
    await input.press('Tab');
    await expect(staged.getByRole('button', { name: 'Remove user01', exact: true })).toHaveCSS('outline-style', 'solid');
    await dialog.screenshot({ path: info.outputPath('coarse-picker.png'), animations: 'disabled' });
    await remove.tap();
    await expect(input).toBeFocused();
    await expect(staged.getByRole('listitem')).toHaveCount(10);
  });
});

test('shows different access after POST, readback and retry until the owner explicitly changes it', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 750 });
  const access = new Map<string, { id: string; handle: string; permission: string; permission_version: number; allow_public_link_writes: boolean }>();
  const posts: { handle: string; permission: string; allow_public_link_writes: boolean }[] = [];
  const changes: unknown[] = [];
  await mockPrivateLibraries(page);
  await page.route('**/entries/field-work/direct-grants*', route => {
    const query = new URL(route.request().url()).searchParams.get('q');
    const json = (value: unknown) => route.fulfill({ json: value });
    if (query) return json({ items: [query] });
    if (route.request().method() === 'GET') return json({ items: [...access.values()], publication_id: null });

    const { handle, permission = 'read', allow_public_link_writes = false } = route.request().postDataJSON();
    posts.push({ handle, permission, allow_public_link_writes });
    if (handle === 'casey' && posts.filter(post => post.handle === handle).length === 1) {
      return route.abort('connectionreset');
    }
    const existing = { id: handle, handle, permission: handle === 'casey' ? 'read' : 'write', permission_version: 3, allow_public_link_writes: false };
    access.set(handle, existing);
    if (handle === 'blair') return route.abort('connectionreset');
    return json(existing);
  });
  await page.route('**/direct-grants/alex', route => {
    expect(route.request().method()).toBe('PATCH');
    const request = route.request().postDataJSON();
    changes.push(request);
    const prior = access.get('alex')!;
    if (changes.length === 1) {
      access.set('alex', { ...prior, permission_version: 4 });
    } else {
      access.set('alex', { ...prior, allow_public_link_writes: true, permission_version: 5 });
    }
    return route.abort('connectionreset');
  });
  await page.goto('/#libraries');
  await signInLibraryOwner(page);
  await page.getByRole('button', { name: 'Share Field work', exact: true }).press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Share Field work' });
  const input = dialog.getByRole('combobox', { name: 'Account name' });
  const share = dialog.getByRole('button', { name: 'Share', exact: true });
  const permission = dialog.getByLabel('Permission');
  const row = (handle: string) => dialog.getByRole('list', { name: 'Accounts with direct access' })
    .getByRole('listitem').filter({ hasText: handle });
  for (const handle of ['alex', 'blair', 'casey']) {
    await input.fill(handle);
    await dialog.getByRole('option', { name: handle, exact: true }).click();
  }
  await permission.selectOption('write');
  await dialog.getByRole('checkbox', { name: 'Allow contributions to folders with public links' }).check();
  await share.press('Enter');
  const refresh = dialog.getByRole('button', { name: 'Refresh access' });
  await expect(refresh).toBeFocused();
  await refresh.press('Enter');
  await expect(input).toBeFocused();
  for (const handle of ['alex', 'blair']) {
    await expect(row(handle)).toContainText('Write with public contributions blocked');
    await expect(row(handle).getByRole('status')).toHaveText('Existing access kept. Requested permission: Write with public contributions.');
  }

  await expect(permission).toHaveValue('read');
  await expect(dialog.getByRole('list', { name: 'Selected accounts' })).toContainText('Requested permission: Write with public contributions');
  await share.press('Enter');
  await expect(row('casey').getByRole('status')).toHaveText('Existing access kept. Requested permission: Write with public contributions.');
  await expect(dialog.getByText(/^Shared with \d|^Direct access confirmed/)).toHaveCount(0);
  expect(posts).toEqual(['alex', 'blair', 'casey', 'casey'].map(handle => ({ handle, permission: 'write', allow_public_link_writes: true })));
  expect(changes).toEqual([]);
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);

  const allow = row('alex').getByRole('button', { name: 'Allow contributions to folders with public links for alex' });
  await allow.press('Enter');
  await expect(dialog.getByRole('alert')).toHaveText('Access differs from your request. Review the current access.');
  await expect(row('alex').getByRole('status')).toContainText('Requested permission: Write with public contributions');
  await expect(allow).toBeFocused();
  await allow.press('Enter');
  await expect(row('alex').getByRole('status')).toHaveCount(0);
  await expect(row('alex').getByRole('button', { name: 'Block contributions to folders with public links for alex' })).toBeFocused();
  await expect(row('blair').getByRole('status')).toBeVisible();
  await expect(dialog.getByText('Contributions to folders with public links allowed for alex.')).toBeVisible();
  expect(changes).toEqual([3, 4].map(expected_version => ({ permission: 'write', allow_public_link_writes: true, expected_version })));
});

for (const scenario of [
  { name: 'PATCH response', saved: true, lostResponse: false, failedReadback: false },
  { name: 'immediate readback', saved: true, lostResponse: true, failedReadback: false },
  { name: 'manual refresh', saved: true, lostResponse: true, failedReadback: true },
  { name: 'unconfirmed readback', saved: false, lostResponse: true, failedReadback: false },
  { name: 'unconfirmed manual refresh', saved: false, lostResponse: true, failedReadback: true },
]) {
  test(`reconciles a different explicit access choice after ${scenario.name}`, async ({ page }) => {
    let grant = { id: 'alex', handle: 'alex', permission: 'write', allow_public_link_writes: false, permission_version: 3 };
    let shared = false;
    let failNextRead = false;
    await mockPrivateLibraries(page);
    await page.route('**/entries/field-work/direct-grants*', route => {
      if (new URL(route.request().url()).searchParams.has('q')) return route.fulfill({ json: { items: ['alex'] } });
      if (route.request().method() === 'POST') {
        expect(route.request().postDataJSON()).toEqual({ handle: 'alex', permission: 'write', allow_public_link_writes: true });
        shared = true;
        return route.fulfill({ json: grant });
      }
      if (failNextRead) {
        failNextRead = false;
        return route.fulfill({ status: 503, json: { code: 'unavailable' } });
      }
      return route.fulfill({ json: { items: shared ? [grant] : [], publication_id: null } });
    });
    await page.route('**/direct-grants/alex', route => {
      expect(route.request().method()).toBe('PATCH');
      expect(route.request().postDataJSON()).toEqual({ permission: 'read', allow_public_link_writes: false, expected_version: 3 });
      if (scenario.saved) grant = { ...grant, permission: 'read', permission_version: 4 };
      failNextRead = scenario.failedReadback;
      return scenario.lostResponse ? route.abort('connectionreset') : route.fulfill({ json: grant });
    });

    await page.goto('/#libraries');
    await signInLibraryOwner(page);
    await page.getByRole('button', { name: 'Share Field work', exact: true }).press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Share Field work' });
    await dialog.getByRole('combobox', { name: 'Account name' }).fill('alex');
    await dialog.getByRole('option', { name: 'alex', exact: true }).click();
    await dialog.getByLabel('Permission').selectOption('write');
    await dialog.getByRole('checkbox', { name: 'Allow contributions to folders with public links' }).check();
    await dialog.getByRole('button', { name: 'Share', exact: true }).press('Enter');

    const row = dialog.getByRole('list', { name: 'Accounts with direct access' }).getByRole('listitem');
    const priorNote = 'Existing access kept. Requested permission: Write with public contributions.';
    await expect(row.getByRole('status')).toHaveText(priorNote);
    await row.getByRole('button', { name: 'Make read-only for alex' }).press('Enter');
    if (scenario.failedReadback) {
      await expect(dialog.getByRole('alert')).toHaveText('Could not confirm the change. Refresh access before trying again.');
      await dialog.getByRole('button', { name: 'Refresh access' }).press('Enter');
    } else if (!scenario.saved) {
      await expect(dialog.getByRole('alert')).toHaveText('Access differs from your request. Review the current access.');
    }
    if (scenario.saved) {
      await expect(row.getByText('Read only', { exact: true })).toBeVisible();
      await expect(row.getByRole('status')).toHaveCount(0);
    } else {
      await expect(row.getByText('Write with public contributions blocked', { exact: true })).toBeVisible();
      await expect(row.getByRole('status')).toHaveText(priorNote);
    }
  });
}

for (const { kind, item, id, ownerPath, sharedPath } of [
  { kind: 'folder', item: 'Projects', id: 'field-projects', ownerPath: '/#files/field-work', sharedPath: '#shared/field-projects' },
  { kind: 'file', item: 'survey.txt', id: 'file-0', ownerPath: '/#files/field-projects', sharedPath: '#shared/file/file-0' },
]) {
  test(`copies the recipient address for a named ${kind} share`, async ({ page, baseURL, context }) => {
    const grant = { id: 'a'.repeat(32), handle: 'reader', permission: 'read', permission_version: 1, allow_public_link_writes: false };
    const requests: string[] = [];
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await mockPrivateLibraries(page);
    await page.route(`**/entries/${id}/direct-grants`, route => route.fulfill({ json: { items: [grant] } }));
    await page.goto(ownerPath);
    await signInLibraryOwner(page);
    await page.getByRole('button', { name: `Options for ${item}` }).click();
    await page.getByRole('menuitem', { name: 'Share', exact: true }).press('Enter');
    const dialog = page.getByRole('dialog', { name: `Share ${item}`, exact: true });
    const named = dialog.getByRole('button', { name: 'Named accounts', exact: true });
    const publicLink = dialog.getByRole('button', { name: 'Anyone with the link', exact: true });
    if (kind === 'file') await named.press('Enter');
    const copy = dialog.getByRole('button', { name: 'Copy link for reader', exact: true });
    await expect(copy).toBeEnabled();
    page.on('request', request => {
      if (request.method() !== 'GET') requests.push(request.method());
    });
    const address = `${baseURL}/${sharedPath}?grant=${grant.id}`;
    const status = dialog.getByRole('status');
    await copy.press('Enter');
    await expect(status).toHaveText('Link for reader copied.');
    await expect(copy).toBeFocused();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(address);

    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }));
    await copy.press('Enter');
    await expect(status).toHaveText('Could not copy link for reader. Copy it from the address field.');
    await expect(status).toBeVisible();
    await expect(copy).toBeFocused();
    await expect(dialog.getByRole('textbox', { name: 'Share address for reader' })).toHaveValue(address);
    await publicLink.press('Enter');
    await named.press('Enter');
    await expect(status).toBeEmpty();
    await expect(dialog.getByRole('textbox', { name: 'Share address for reader' })).toHaveCount(0);
    expect(requests).toEqual([]);
  });
}


test('copy identifies each recipient and ignores overlapping and late results', async ({ page, baseURL }) => {
  const grants = ['reader', 'other'].map((handle, i) => ({ id: String(i + 1).repeat(32), handle, permission: 'read', permission_version: 1, allow_public_link_writes: false }));
  await mockPrivateLibraries(page);
  await page.route('**/entries/field-projects/direct-grants', route => route.fulfill({ json: { items: grants } }));
  await page.goto('/#files/field-work');
  await signInLibraryOwner(page);
  await page.getByRole('button', { name: 'Options for Projects' }).click();
  await page.getByRole('menuitem', { name: 'Share', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Share Projects' });
  const reader = dialog.getByRole('button', { name: 'Copy link for reader', exact: true });
  const other = dialog.getByRole('button', { name: 'Copy link for other', exact: true });
  await expect(reader).toBeVisible();
  await expect(other).toBeVisible();
  await page.evaluate(() => {
    const state = window as any;
    state.writes = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: (text: string) => {
      state.writes.push(text);
      return new Promise<void>((resolve, reject) => { state.resolveCopy = resolve; state.rejectCopy = reject; });
    } } });
  });
  const requests: string[] = [];
  const record = (request: import('@playwright/test').Request) => requests.push(`${request.method()} ${request.url()}`);
  page.on('request', record);
  await reader.click();
  await other.click({ force: true });
  expect(await page.evaluate(() => (window as any).writes)).toEqual([`${baseURL}/#shared/field-projects?grant=${grants[0].id}`]);
  await page.evaluate(() => (window as any).resolveCopy());
  await expect(dialog.getByRole('status')).toHaveText('Link for reader copied.');
  await other.click();
  await page.evaluate(() => (window as any).rejectCopy(new DOMException('denied', 'NotAllowedError')));
  await expect(dialog.getByRole('status')).toHaveText('Could not copy link for other. Copy it from the address field.');
  await expect(dialog.getByRole('textbox', { name: 'Share address for other' })).toHaveValue(`${baseURL}/#shared/field-projects?grant=${grants[1].id}`);
  expect(requests).toEqual([]);
  page.off('request', record);
  await reader.click();
  await dialog.getByRole('button', { name: 'Anyone with the link' }).click();
  await dialog.getByRole('button', { name: 'Named accounts' }).click();
  await other.click({ force: true });
  expect(await page.evaluate(() => (window as any).writes)).toHaveLength(3);
  await page.evaluate(() => (window as any).resolveCopy());
  await expect(dialog.getByText('Link for reader copied.')).toHaveCount(0);
  await reader.click();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await page.evaluate(() => (window as any).rejectCopy(new DOMException('denied', 'NotAllowedError')));
  await page.getByRole('button', { name: 'Options for Projects' }).click();
  await page.getByRole('menuitem', { name: 'Share', exact: true }).click();
  await expect(dialog.getByText(/Could not copy link for reader/)).toHaveCount(0);
});

test('a named file share shows a disabled recipient and can be revoked', async ({ page }) => {
  const file = { id: 'file', parent_id: 'root', name: 'brief.txt', kind: 'file', etag: 'file:1', size: 5 };
  let shared = true;
  await page.route('**/*', route => {
    const { pathname } = new URL(route.request().url());
    const json = (value: unknown) => route.fulfill({ json: value });
    if (pathname === '/instance') return json({ name: 'Sylux' });
    if (pathname === '/auth/csrf') return json({ csrf_token: 'csrf' });
    if (pathname === '/auth/local') return json({ account_id: 'owner', handle: 'owner', role: 'user', csrf_token: 'csrf' });
    if (pathname === '/libraries') return json({ items: [root] });
    if (pathname === '/folders/root/path') return json({ items: [root] });
    if (pathname === '/folders/root/children') return json({ root, items: [file], next_cursor: null, has_more: false });
    if (pathname === '/entries/file/direct-grants') return json({ items: shared ? [{ id: 'g', handle: 'member', permission: 'read', permission_version: 1, allow_public_link_writes: false, suspended: true }] : [] });
    if (pathname === '/direct-grants/g' && route.request().method() === 'DELETE') { shared = false; return route.fulfill({ status: 204 }); }
    if (pathname === '/entries/file/share-links') return json([]);
    return route.continue();
  });
  await page.goto('/#files/root');
  await page.getByLabel('Account name').fill('owner');
  await page.getByLabel('Password', { exact: true }).fill('password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Options for brief.txt' }).click();
  await page.getByRole('menuitem', { name: 'Share', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Share brief.txt' });
  await dialog.getByRole('button', { name: 'Named accounts' }).click();
  await expect(dialog.getByText('Access suspended')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Copy link for member' })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Revoke access for member' }).click();
  await expect(dialog.getByText('Access suspended')).toHaveCount(0);
});
