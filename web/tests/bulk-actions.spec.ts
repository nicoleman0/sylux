import { expect, test, type Page } from '@playwright/test';

type Failure = { status: number; code: string };
type Mutation = { id: string; action: 'move' | 'trash'; parent?: string; etag?: string };

async function installBulkBackend(page: Page, paginated = false) {
  const root = { id: 'root', parent_id: null, name: 'Files', kind: 'folder', etag: '"root:1"' };
  const entries = [
    { id: 'alpha', parent_id: 'root', name: 'alpha.bin', kind: 'file', size: 3, etag: '"alpha:1"' },
    { id: 'beta', parent_id: 'root', name: 'beta.bin', kind: 'file', size: 4, etag: '"beta:1"' },
    { id: 'gamma', parent_id: 'root', name: 'gamma.bin', kind: 'file', size: 5, etag: '"gamma:1"' },
    { id: 'destination', parent_id: 'root', name: 'Destination', kind: 'folder', etag: '"destination:1"' },
    { id: 'later', parent_id: 'root', name: 'later.bin', kind: 'file', size: 6, etag: '"later:1"' },
  ];
  const mutations: Mutation[] = [];
  const failures = new Map<string, Failure>();
  const deleted = new Set<string>();
  const appliedFailures = new Set<string>();
  let rootReads = 0;
  await page.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const json = (value: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
    if (path === '/auth/csrf') return json({ csrf_token: 'csrf' });
    if (path === '/auth/local') {
      const handle = (request.postDataJSON() as { handle: string }).handle;
      return json({ account_id: handle, handle, role: 'user', csrf_token: 'csrf' });
    }
    if (path === '/auth/logout') return route.fulfill({ status: 204 });
    if (path === '/entries/search') return json({ items: [], next_cursor: null, has_more: false });
    if (path === '/trash') return json({ items: entries.filter(entry => deleted.has(entry.id)).map(entry => ({ ...entry, library_name: 'Files', original_path: [] })), next_cursor: null, has_more: false });
    if (path === '/libraries') return json({ items: [root] });
    if (path === '/folders/root/path') return json({ items: [root] });
    if (/^\/folders\/[^/]+\/children$/.test(path)) {
      const isRoot = path === '/folders/root/children';
      if (isRoot) rootReads++;
      const parent = isRoot ? 'root' : path.split('/')[2];
      const visible = entries.filter(entry => entry.parent_id === parent && !deleted.has(entry.id));
      const nextPage = url.searchParams.has('cursor');
      const items = isRoot && paginated ? visible.filter(entry => nextPage ? entry.id === 'later' : entry.id !== 'later') : visible.filter(entry => entry.id !== 'later');
      return json({ items, next_cursor: isRoot && paginated && !nextPage ? 'second-page' : null, has_more: isRoot && paginated && !nextPage });
    }
    if (/^\/entries\/[^/]+\/move$/.test(path) || (request.method() === 'DELETE' && /^\/entries\/[^/]+$/.test(path))) {
      const id = path.split('/')[2]!;
      const action = request.method() === 'DELETE' ? 'trash' : 'move';
      const parent = action === 'move' ? (request.postDataJSON() as { parent_id: string }).parent_id : undefined;
      mutations.push({ id, action, ...(parent ? { parent } : {}), etag: request.headers()['if-match'] });
      const failure = failures.get(id);
      if (failure) {
        if (appliedFailures.has(id)) {
          if (action === 'trash') deleted.add(id);
          else entries.find(entry => entry.id === id)!.parent_id = parent!;
        }
        return json({ code: failure.code }, failure.status);
      }
      const entry = entries.find(entry => entry.id === id)!;
      if (action === 'trash') { deleted.add(id); return route.fulfill({ status: 204 }); }
      entry.parent_id = parent!; entry.etag = `"${id}:2"`;
      return json(entry);
    }
    await route.continue();
  });
  await page.goto('/#files/root');
  await signIn(page, 'owner');
  return { mutations, failures, appliedFailures, entries, deleted, rootReads: () => rootReads };
}

async function signIn(page: Page, handle: string) {
  await page.getByLabel('Account name').fill(handle);
  await page.getByLabel('Password', { exact: true }).fill('password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  if (new URL(page.url()).hash === '#libraries') await page.getByRole('navigation', { name: 'Storage', exact: true }).getByRole('button', { name: 'Files', exact: true }).click();
  await expect(page.getByRole('row', { name: 'alpha.bin', exact: true })).toBeVisible();
}

async function select(page: Page, ...names: string[]) {
  for (const name of names) await page.getByRole('checkbox', { name: `Select ${name}`, exact: true }).check();
}

async function moveSelected(page: Page) {
  await page.getByRole('button', { name: 'Move selected', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Destination', exact: true }).click();
  await dialog.getByRole('button', { name: 'Move here', exact: true }).click();
}

async function trashSelected(page: Page) {
  await page.locator('.selection-toolbar').getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Move to Trash', exact: true }).click();
}

test('bulk move confirms each current audience and retries without reusing consent', async ({ page }) => {
  const backend = await installBulkBackend(page);
  const original = 'a'.repeat(43), changed = 'b'.repeat(43);
  const beta = 'c'.repeat(43), retry = 'd'.repeat(43);
  const attempts: { id: string; token?: string }[] = [];
  let betaPrompts = 0;
  await page.route('**/entries/*/move', route => {
    const id = new URL(route.request().url()).pathname.split('/')[2];
    const token = route.request().headers()['x-share-confirmation'];
    attempts.push({ id, token });
    if ((id === 'alpha' && token === changed) || (id === 'beta' && token === retry)) return route.fallback();
    const challenge = id === 'alpha' ? (token ? changed : original) : (++betaPrompts === 1 ? beta : retry);
    return route.fulfill({ status: 409, json: {
      code: 'sharing_confirmation_required',
      confirmation: { token: challenge, new_recipients: challenge === original ? ['alice'] : ['alice', 'bob'], lost_recipients: [], carried_recipients: [], exposes_to_all: false, removes_access_for_all: false },
    } });
  });
  await select(page, 'alpha.bin', 'beta.bin');
  await moveSelected(page);
  const alpha = page.getByRole('dialog', { name: 'Move alpha.bin?', exact: true });
  await expect(alpha.getByText('alice', { exact: true })).toBeVisible();
  await expect(alpha.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await alpha.getByRole('button', { name: 'Confirm move' }).click();
  await expect(alpha.getByText('Sharing changed.', { exact: false })).toBeVisible();
  await expect(alpha.getByText('bob', { exact: true })).toBeVisible();
  expect(backend.mutations).toEqual([]);
  await alpha.getByRole('button', { name: 'Confirm move' }).click();

  const betaDialog = page.getByRole('dialog', { name: 'Move beta.bin?', exact: true });
  await expect(betaDialog.getByText('bob', { exact: true })).toBeVisible();
  await betaDialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('row', { name: 'beta.bin', exact: true })).toBeVisible();
  await expect(page.getByRole('row', { name: 'alpha.bin', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Retry failed items' }).click();
  const picker = page.getByRole('dialog', { name: 'Move 1 selected items' });
  await picker.getByRole('button', { name: 'Destination', exact: true }).click();
  await picker.getByRole('button', { name: 'Move here', exact: true }).click();
  await expect(betaDialog.getByText('bob', { exact: true })).toBeVisible();
  await betaDialog.getByRole('button', { name: 'Confirm move' }).click();
  await expect(page.getByRole('region', { name: 'Move results' }).getByRole('status')).toHaveText('2 items moved');
  expect(attempts).toEqual([
    { id: 'alpha', token: undefined }, { id: 'alpha', token: original }, { id: 'alpha', token: changed },
    { id: 'beta', token: undefined }, { id: 'beta', token: undefined }, { id: 'beta', token: retry },
  ]);
  expect(backend.mutations.map(item => item.id)).toEqual(['alpha', 'beta']);
});

test('selection works with keyboard and pointer, selects loaded items only, and resets across pages and folders', async ({ page }) => {
  const backend = await installBulkBackend(page, true);
  const header = page.getByRole('columnheader').getByRole('checkbox', { name: 'Select all loaded items', exact: true });
  const alpha = page.getByRole('checkbox', { name: 'Select alpha.bin', exact: true });
  await expect(header).toBeVisible();
  await expect(header).toBeEnabled();
  await expect(header).not.toBeChecked();
  await expect(page.getByRole('group', { name: 'Selected items' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Refresh folder', exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(header).toBeFocused();
  await page.keyboard.press('Space');
  await expect(header).toBeChecked();
  await expect(page.getByText('4 selected', { exact: true })).toBeVisible();
  await page.keyboard.press('Space');
  await expect(header).not.toBeChecked();
  await expect(header).toBeFocused();
  await expect(alpha).not.toBeChecked();
  await alpha.focus();
  await page.keyboard.press('Space');
  await expect(alpha).toBeChecked();
  await expect(page.getByText('1 selected', { exact: true })).toBeVisible();
  await select(page, 'beta.bin');
  await expect(page.getByText('2 selected', { exact: true })).toBeVisible();
  await expect(header).toBeChecked({ indeterminate: true });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    for (const theme of ['light', 'dark']) {
      if (theme === 'dark') await page.getByRole('button', { name: 'Switch to dark mode', exact: true }).click();
      await page.keyboard.press('Tab');
      await header.focus();
      await expect(header).toHaveCSS('outline-style', 'solid');
      const target = await header.locator('..').boundingBox();
      expect(target?.width).toBeGreaterThanOrEqual(44);
      expect(target?.height).toBeGreaterThanOrEqual(44);
      expect((await header.boundingBox())?.x).toBeCloseTo((await alpha.boundingBox())!.x, 0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.screenshot({ path: test.info().outputPath(`folder-mixed-${width}-${theme}.png`), animations: 'disabled' });
    }
    await page.getByRole('button', { name: 'Switch to light mode', exact: true }).click();
  }
  await header.click();
  await expect(header).toBeChecked();
  await expect(page.getByText('4 selected', { exact: true })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Select later.bin', exact: true })).toHaveCount(0);
  await header.click();
  await expect(header).not.toBeChecked();
  await expect(alpha).not.toBeChecked();
  await header.click();
  await page.getByRole('button', { name: 'Clear selection', exact: true }).click();
  await expect(alpha).not.toBeChecked();
  await select(page, 'alpha.bin');
  await page.getByRole('button', { name: 'Next page', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: 'Select later.bin', exact: true })).not.toBeChecked();
  await expect(page.getByRole('button', { name: 'Move selected', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Previous page', exact: true }).click();
  await expect(alpha).not.toBeChecked();
  await select(page, 'alpha.bin');
  await page.getByRole('button', { name: 'Open Destination', exact: true }).click();
  await expect(page.getByText('This folder is empty')).toBeVisible();
  await expect(header).toBeDisabled();
  await expect(header).not.toBeChecked();
  await expect(page.getByRole('button', { name: 'Move selected', exact: true })).toHaveCount(0);
  expect(backend.mutations).toEqual([]);
});

test('header selection submits only the loaded file on a later folder page', async ({ page }) => {
  const backend = await installBulkBackend(page, true);
  const header = page.getByRole('columnheader').getByRole('checkbox', { name: 'Select all loaded items', exact: true });
  await header.click();
  await expect(page.getByText('4 selected', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Next page', exact: true }).click();
  const later = page.getByRole('checkbox', { name: 'Select later.bin', exact: true });
  await expect(later).toBeVisible();
  await expect(header).not.toBeChecked();
  await header.click();
  await expect(later).toBeChecked();
  await expect(page.getByText('1 selected', { exact: true })).toBeVisible();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/entries/later', async route => {
    if (route.request().method() === 'DELETE') await pending;
    await route.fallback();
  });
  try {
    await trashSelected(page);
    await expect(page.getByRole('dialog').getByRole('button', { name: 'Moving to Trash…', exact: true })).toBeDisabled();
    await expect(page.getByRole('checkbox', { name: 'Select all loaded items', exact: true, includeHidden: true })).toBeDisabled();
  } finally {
    release();
  }
  const report = page.getByRole('region', { name: 'Trash results' });
  await expect(report.getByRole('status')).toHaveText('Moved to trash');
  expect(backend.mutations).toEqual([{ id: 'later', action: 'trash', etag: '"later:1"' }]);
  await page.getByRole('button', { name: 'Refresh folder', exact: true }).click();
  await expect(report).toHaveCount(0);
});

test('bulk move confirms a destination, reports per-item failures, and retries only failed IDs', async ({ page }, testInfo) => {
  const backend = await installBulkBackend(page);
  backend.failures.set('beta', { status: 409, code: 'name_conflict' });
  backend.failures.set('gamma', { status: 403, code: 'forbidden' });
  await select(page, 'alpha.bin', 'beta.bin', 'gamma.bin');
  await moveSelected(page);
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Files', exact: true })).toBeFocused();
  await expect(page.getByRole('row', { name: 'alpha.bin', exact: true })).toHaveCount(0);
  await expect(page.getByRole('row', { name: 'beta.bin', exact: true })).toBeVisible();
  await expect(page.getByRole('row', { name: 'gamma.bin', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Move results' }).getByText(/another.*name|name.*exists|name.*conflict|another folder/i)).toBeVisible();
  await expect(page.getByRole('region', { name: 'Move results' }).getByText(/permission|forbidden|not allowed/i)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('bulk-move-partial-failure.png'), animations: 'disabled' });
  expect(backend.mutations).toEqual(['alpha', 'beta', 'gamma'].map(id => ({ id, action: 'move', parent: 'destination', etag: `"${id}:1"` })));
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  backend.failures.clear();
  await page.getByRole('button', { name: 'Retry failed items', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Destination', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Move here', exact: true }).click();
  await expect(page.getByRole('row', { name: 'beta.bin', exact: true })).toHaveCount(0);
  await expect(page.getByRole('row', { name: 'gamma.bin', exact: true })).toHaveCount(0);
  expect(backend.mutations.map(item => item.id)).toEqual(['alpha', 'beta', 'gamma', 'beta', 'gamma']);
});

test('bulk trash requires confirmation and keeps conflicting or forbidden items visible', async ({ page }) => {
  const backend = await installBulkBackend(page);
  backend.failures.set('destination', { status: 409, code: 'namespace_conflict' });
  backend.failures.set('beta', { status: 403, code: 'forbidden' });
  await select(page, 'alpha.bin', 'beta.bin', 'Destination');
  await page.locator('.selection-toolbar').getByRole('button', { name: 'Move to Trash', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('3 selected items');
  await expect(dialog).toHaveAccessibleDescription(/Public links and folder shares rooted in the selected items or their contents are permanently revoked\. Named file shares are suspended and resume on restore unless revoked\./);
  expect(backend.mutations).toEqual([]);
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(backend.mutations).toEqual([]);
  await trashSelected(page);
  await expect(page.getByRole('row', { name: 'alpha.bin', exact: true })).toHaveCount(0);
  await expect(page.getByRole('row', { name: 'Destination', exact: true })).toBeVisible();
  await expect(page.getByRole('row', { name: 'beta.bin', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Trash results' }).getByText('This item could not be moved to trash. Refresh before retrying.', { exact: true })).toBeVisible();
  expect(backend.mutations).toEqual(['alpha', 'beta', 'destination'].map(id => ({ id, action: 'trash', etag: `"${id}:1"` })));
});

test('uncertain bulk responses require a refresh before any retry', async ({ page }) => {
  const backend = await installBulkBackend(page);
  backend.failures.set('beta', { status: 503, code: 'unavailable' });
  await select(page, 'alpha.bin', 'beta.bin');
  await trashSelected(page);
  await expect(page.getByRole('row', { name: 'alpha.bin', exact: true })).toHaveCount(0);
  await expect(page.getByRole('row', { name: 'beta.bin', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Refresh before retry', exact: true })).toBeVisible();
  const retry = page.getByRole('button', { name: 'Retry failed items', exact: true });
  if (await retry.count()) await expect(retry).toBeDisabled();
  const reads = backend.rootReads();
  backend.failures.clear();
  await page.getByRole('button', { name: 'Refresh before retry', exact: true }).click();
  await expect.poll(backend.rootReads).toBeGreaterThan(reads);
  expect(backend.mutations.map(item => item.id)).toEqual(['alpha', 'beta']);
});

test('selection is cleared when switching accounts', async ({ page }) => {
  const backend = await installBulkBackend(page);
  await select(page, 'alpha.bin', 'beta.bin');
  await page.getByRole('button', { name: 'Account', exact: true }).click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await signIn(page, 'second');
  await expect(page.getByRole('checkbox', { name: 'Select alpha.bin', exact: true })).not.toBeChecked();
  await expect(page.getByRole('button', { name: 'Move selected', exact: true })).toHaveCount(0);
  expect(backend.mutations).toEqual([]);
});

test('an expired session stops the batch before later selected items are sent', async ({ page }) => {
  const backend = await installBulkBackend(page);
  backend.failures.set('alpha', { status: 401, code: 'unauthorized' });
  await select(page, 'alpha.bin', 'beta.bin', 'gamma.bin');
  await trashSelected(page);
  await expect(page.getByLabel('Account name')).toBeVisible();
  expect(backend.mutations.map(item => item.id)).toEqual(['alpha']);
  backend.failures.clear();
  await signIn(page, 'second');
  await expect(page.getByRole('checkbox', { name: 'Select beta.bin', exact: true })).not.toBeChecked();
  expect(backend.mutations.map(item => item.id)).toEqual(['alpha']);
});


test('refresh reconciles committed trash beyond page one after its response fails without replaying it', async ({ page }) => {
  const backend = await installBulkBackend(page);
  backend.failures.set('alpha', { status: 503, code: 'unavailable' });
  backend.appliedFailures.add('alpha');
  await select(page, 'alpha.bin', 'beta.bin');
  await trashSelected(page);
  await expect(page.getByRole('button', { name: 'Refresh before retry', exact: true })).toBeVisible();
  backend.failures.clear();
  const trashReads: number[] = [];
  await page.route('**/trash?*', route => {
    const offset = Number(new URL(route.request().url()).searchParams.get('cursor') ?? 0);
    trashReads.push(offset);
    const padding = Array.from({ length: 100 }, (_, i) => ({ id: `old-${i}`, name: `A${String(i).padStart(3, '0')}`, parent_id: 'root', kind: 'file', size: 1, etag: '1', library_name: 'Files', original_path: [] }));
    const items = [...padding, ...backend.entries.filter(entry => backend.deleted.has(entry.id)).map(entry => ({ ...entry, library_name: 'Files', original_path: [] }))];
    return route.fulfill({ json: { items: items.slice(offset, offset + 100), next_cursor: offset ? null : '100', has_more: !offset } });
  });
  await page.getByRole('button', { name: 'Refresh before retry', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Refresh before retry', exact: true })).toHaveCount(0);
  await expect(page.getByRole('row', { name: 'alpha.bin', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Retry failed items', exact: true })).toHaveCount(0);
  expect(backend.mutations.map(item => item.id)).toEqual(['alpha', 'beta']);
  expect(trashReads).toEqual([0, 100]);
});

test('header selection moves only the loaded page to an allowed destination', async ({ page }) => {
  const backend = await installBulkBackend(page, true);
  const allowed = backend.entries.find(entry => entry.id === 'later')!;
  Object.assign(allowed, { name: 'Allowed', kind: 'folder' });
  backend.entries.push({ id: 'child', parent_id: 'destination', name: 'Child', kind: 'folder', etag: '"child:1"' });
  const table = page.getByRole('table', { name: 'Files in current folder' });
  await table.getByRole('checkbox', { name: 'Select all loaded items', exact: true }).check();
  await expect(page.getByText('4 selected', { exact: true })).toBeVisible();
  await expect(table.getByRole('checkbox', { name: 'Select Allowed', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Move selected', exact: true }).click();

  const dialog = page.getByRole('dialog', { name: 'Move 4 selected items' });
  const folders = dialog.getByRole('group', { name: 'Destination folders' });
  const confirm = dialog.getByRole('button', { name: 'Move here', exact: true });
  await expect(dialog.getByText('The selected items are already here.')).toBeVisible();
  await expect(confirm).toBeDisabled();
  await expect(folders.getByRole('button', { name: 'Destination', exact: true })).toHaveCount(0);
  await expect(folders.getByRole('button', { name: 'Child', exact: true })).toHaveCount(0);
  await folders.getByRole('button', { name: 'More destination folders' }).click();
  await folders.getByRole('button', { name: 'Allowed', exact: true }).click();
  await expect(confirm).toBeEnabled();
  expect(backend.mutations).toEqual([]);
  await confirm.click();

  await expect(page.getByRole('region', { name: 'Move results' }).getByRole('status')).toHaveText('4 items moved');
  expect(backend.mutations).toEqual(['alpha', 'beta', 'gamma', 'destination'].map(id => ({
    id, action: 'move', parent: 'later', etag: `"${id}:1"`,
  })));
  for (const name of ['alpha.bin', 'beta.bin', 'gamma.bin', 'Destination']) {
    await expect(table.getByRole('row', { name, exact: true })).toHaveCount(0);
  }
  await page.getByRole('button', { name: 'Next page', exact: true }).click();
  await page.getByRole('button', { name: 'Open Allowed', exact: true }).click();
  for (const name of ['alpha.bin', 'beta.bin', 'gamma.bin', 'Destination']) {
    await expect(table.getByRole('row', { name, exact: true })).toBeVisible();
  }
});

test('mixed selection with no valid destination hides the selected branch and returns focus', async ({ page }, testInfo) => {
  const backend = await installBulkBackend(page);
  backend.entries.push({ id: 'nested', parent_id: 'destination', name: 'Nested', kind: 'folder', etag: '"nested:1"' });
  await select(page, 'alpha.bin', 'Destination');
  const trigger = page.getByRole('button', { name: 'Move selected', exact: true });
  await trigger.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('group', { name: 'Destination folders' }).getByRole('button')).toHaveCount(0);
  await expect(dialog.getByText('No other folders here.', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Move here', exact: true })).toBeDisabled();
  await dialog.screenshot({ path: testInfo.outputPath('bulk-move-no-destination.png'), animations: 'disabled' });
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  expect(backend.mutations).toEqual([]);
});

async function installSearchBulkBackend(page: Page, count = 4, pageSize = 50) {
  const backend = await installBulkBackend(page);
  const root = { id: 'root', parent_id: null, name: 'Files', kind: 'folder', etag: '"root:1"' };
  const sources = ['Work', 'Home'].map((name, index) => ({ id: `source-${index}`, parent_id: 'root', name, kind: 'folder', etag: `"source-${index}:1"` }));
  backend.entries.push(...sources);
  for (let index = 0; index < count; index++) backend.entries.push({
    id: `match-${index}`, parent_id: sources[index % 2]!.id, name: count === 4 ? 'match.bin' : `match-${String(index).padStart(2, '0')}.bin`, kind: 'file', size: index, etag: `"match-${index}:1"`,
  });
  let staleNext = false;
  let searches = 0;
  await page.route('**/entries/search**', async route => {
    searches++;
    const url = new URL(route.request().url());
    if (staleNext && url.searchParams.has('cursor')) {
      staleNext = false;
      return route.fulfill({ status: 409, json: { code: 'listing_changed' } });
    }
    const query = url.searchParams.get('q')!;
    const matches = backend.entries.filter(entry => entry.name.includes(query) && !backend.deleted.has(entry.id));
    const offset = Number(url.searchParams.get('cursor') ?? 0);
    const items = matches.slice(offset, offset + pageSize).map(entry => ({ entry, location: entry.parent_id === 'root' ? [root] : [root, backend.entries.find(folder => folder.id === entry.parent_id)!] }));
    const more = offset + pageSize < matches.length;
    return route.fulfill({ json: { items, next_cursor: more ? String(offset + pageSize) : null, has_more: more } });
  });
  await page.getByRole('searchbox').fill('match');
  await expect(page.getByRole('region', { name: 'Search results', exact: true })).toHaveAttribute('aria-busy', 'false');
  return { ...backend, staleNext: () => { staleNext = true; }, searches: () => searches };
}

for (const surface of ['Files', 'Search'] as const) {
  for (const touch of [false, true]) {
    for (const theme of ['light', 'dark'] as const) {
      const viewport = touch ? { width: 390, height: 844 } : { width: 1440, height: 900 };
      test.describe(`${surface} selection at ${viewport.width}px in ${theme}`, () => {
        test.use({ viewport, hasTouch: touch, isMobile: touch, colorScheme: theme });

        test('keeps checkboxes in place and submits only the intended item', async ({ page }, testInfo) => {
          const backend = surface === 'Search' ? await installSearchBulkBackend(page) : await installBulkBackend(page);
          const table = page.getByRole('table', { name: surface === 'Files' ? 'Files in current folder' : 'Search matches' });
          const header = table.getByRole('checkbox', { name: 'Select all loaded items' });
          const rows = table.getByRole('cell').getByRole('checkbox');
          const first = rows.first();
          const last = rows.last();
          const lastRow = table.getByRole('row').last();
          const toolbar = page.getByRole('group', { name: 'Selected items' });
          const atOriginalPoint = async (box: NonNullable<Awaited<ReturnType<typeof first.boundingBox>>>) => {
            const x = box.x + box.width / 2;
            const y = box.y + box.height / 2;
            if (touch) await page.touchscreen.tap(x, y);
            else await page.mouse.click(x, y);
          };
          await expect(rows).toHaveCount(4);
          // The sticky workspace header can leave fewer rows on the first screen, so scroll like a
          // user until the last row is visible, then require every target to be seen and hit.
          const overflow = await last.evaluate(node => Math.ceil(node.getBoundingClientRect().bottom - innerHeight + 8));
          if (overflow > 0) {
            await page.mouse.move(200, 400);
            await page.mouse.wheel(0, overflow);
            await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(0);
          }
          for (const target of [header, first, last]) {
            await expect(target).toBeInViewport({ ratio: 1 });
            await expect.poll(() => target.evaluate(node => {
              const box = node.getBoundingClientRect();
              const chrome = document.querySelector('.workspace-header')!.getBoundingClientRect().bottom;
              return box.top >= chrome && node === document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
            })).toBe(true);
          }
          const headerBox = (await header.boundingBox())!;
          const firstBox = (await first.boundingBox())!;
          const lastBox = (await last.boundingBox())!;
          const lastRowBox = await lastRow.boundingBox();
          const expectStable = async () => {
            expect(await header.boundingBox()).toEqual(headerBox);
            expect(await first.boundingBox()).toEqual(firstBox);
            expect(await last.boundingBox()).toEqual(lastBox);
            expect(await lastRow.boundingBox()).toEqual(lastRowBox);
          };

          await atOriginalPoint(headerBox);
          await expect(page.getByText('4 selected', { exact: true })).toBeVisible();
          await expect(table.getByRole('group', { name: 'Selected items' })).toHaveCount(0);
          await expectStable();
          await atOriginalPoint(headerBox);
          await expect(header).not.toBeChecked();
          await expect(toolbar).toHaveCount(0);
          await expectStable();

          for (const [row, box] of [[first, firstBox], [last, lastBox]] as const) {
            await atOriginalPoint(box);
            await expect(row).toBeChecked();
            await expect(page.getByText('1 selected', { exact: true })).toBeVisible();
            await expectStable();
            await atOriginalPoint(box);
            await expect(row).not.toBeChecked();
            await expect(toolbar).toHaveCount(0);
            await expectStable();
          }

          await atOriginalPoint(firstBox);
          await atOriginalPoint(lastBox);
          await expect(page.getByText('2 selected', { exact: true })).toBeVisible();
          await expectStable();
          await toolbar.getByRole('button', { name: 'Clear selection', exact: true }).click();
          await expect(first).toBeFocused();
          await expectStable();

          await page.keyboard.press('Space');
          await expect(first).toBeChecked();
          await expect(header).toBeChecked({ indeterminate: true });
          await page.keyboard.press('Shift+ArrowDown');
          await expect(page.getByText('2 selected', { exact: true })).toBeVisible();
          await expectStable();
          await page.keyboard.press('Escape');
          await expect(toolbar).toHaveCount(0);
          await expectStable();

          await atOriginalPoint(lastBox);
          for (const name of ['Clear selection', 'Download', 'Move selected', 'Move to Trash']) {
            const action = toolbar.getByRole('button', { name, exact: true });
            await expect(action).toBeInViewport({ ratio: 1 });
            if (touch) {
              const box = (await action.boundingBox())!;
              expect(box.width).toBeGreaterThanOrEqual(44);
              expect(box.height).toBeGreaterThanOrEqual(44);
              await action.tap({ trial: true });
            } else await action.click({ trial: true });
          }
          await page.screenshot({ path: testInfo.outputPath('selected.png'), animations: 'disabled' });
          const targetId = await lastRow.getAttribute('data-entry-id');
          const targetName = await lastRow.getAttribute('aria-label');
          await toolbar.getByRole('button', { name: 'Move to Trash', exact: true }).click();
          const dialog = page.getByRole('dialog');
          await expect(dialog.getByRole('listitem')).toHaveText([targetName!]);
          expect(backend.mutations).toEqual([]);
          await dialog.getByRole('button', { name: 'Move to Trash', exact: true }).click();
          await expect.poll(() => backend.mutations.map(({ id, action }) => ({ id, action }))).toEqual([{ id: targetId, action: 'trash' }]);
        });
      });
    }
  }
}

for (const surface of ['Files', 'Search'] as const) {
  for (const width of [320, 390, 1440]) {
    const touch = width !== 1440;
    test.describe(`${surface} archive at ${width}px`, () => {
      test.use({ viewport: { width, height: 900 }, hasTouch: touch, isMobile: touch });

      test('keeps the list and selection controls stable during archive preparation', async ({ page }) => {
        const large = width === 320;
        const backend = surface === 'Search'
          ? await installSearchBulkBackend(page, large ? 101 : 5, large ? 100 : 4)
          : await installBulkBackend(page, true);
        if (surface === 'Files' && large) {
          for (let index = 0; index < 96; index++) {
            const id = `fixture-${index}`;
            backend.entries.push({ id, parent_id: 'root', name: `${id}.bin`, kind: 'file', size: 1, etag: `"${id}:1"` });
          }
          await page.getByRole('button', { name: 'Refresh folder', exact: true }).click();
        }
        const table = page.getByRole('table', { name: surface === 'Files' ? 'Files in current folder' : 'Search matches' });
        const header = table.getByRole('checkbox', { name: 'Select all loaded items' });
        const rows = table.getByRole('cell').getByRole('checkbox');
        await expect(rows).toHaveCount(large ? 100 : 4);
        if (large) await header.check();
        else {
          await rows.nth(0).check();
          await rows.nth(1).check();
        }

        const toolbar = page.getByRole('group', { name: 'Selected items' });
        const download = toolbar.getByRole('button', { name: 'Download', exact: true });
        const toolbarFits = () => toolbar.evaluate(group => {
          const slot = group.parentElement!.getBoundingClientRect();
          return Array.from(group.children).every(child => {
            const bounds = child.getBoundingClientRect();
            return bounds.left >= slot.left && bounds.right <= slot.right
              && bounds.top >= slot.top && bounds.bottom <= slot.bottom
              && child.scrollWidth <= child.clientWidth + 2;
          });
        });
        expect(await toolbarFits()).toBe(true);
        const target = rows.nth(2);
        const box = (await target.boundingBox())!;
        await expect(target).toBeInViewport({ ratio: 1 });
        const checkedIds = () => table.locator('[data-entry-id]:has(input:checked)').evaluateAll(rows => rows.map(row => row.getAttribute('data-entry-id')));
        const submitted = await checkedIds();
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        const requests: string[][] = [];
        await page.route('**/archives', async route => {
          expect(route.request().method()).toBe('POST');
          requests.push(route.request().postDataJSON().entry_ids);
          await held;
          await route.fulfill({ status: 500, json: { code: 'internal' } });
        });
        try {
          await download.click();
          const busy = toolbar.getByRole('button', { name: touch ? 'Wait…' : 'Preparing…', exact: true });
          await expect(busy).toBeDisabled();
          await expect(busy).toHaveAttribute('aria-busy', 'true');
          await expect(busy).toHaveAccessibleDescription('Preparing download…');
          await expect.poll(() => requests).toEqual([submitted]);
          await expect(page.getByText('Preparing download…', { exact: true })).toBeVisible();
          expect(await target.boundingBox()).toEqual(box);
          if (surface === 'Search') await expect(toolbar.getByText('Loaded page only')).toBeVisible();
          await expect(toolbar.getByText(large ? '100 selected' : '2 selected', { exact: true })).toBeVisible();
          expect(await toolbarFits()).toBe(true);

          const x = box.x + box.width / 2;
          const y = box.y + box.height / 2;
          if (touch) await page.touchscreen.tap(x, y);
          else await page.mouse.click(x, y);
          const targetId = await target.locator('xpath=ancestor::*[@data-entry-id]').getAttribute('data-entry-id');
          const expected = large ? submitted.filter(id => id !== targetId) : [...submitted, targetId];
          await expect.poll(checkedIds).toEqual(expected);
          expect(requests).toEqual([submitted]);
        } finally {
          release();
        }
        await expect(page.getByRole('status')).toContainText('Download could not be started.');
        await expect(download).toBeEnabled();
        expect(await target.boundingBox()).toEqual(box);
      });
    });
  }
}

for (const action of ['Trash', 'Move'] as const) {
  const touch = action === 'Trash';
  test.describe(`archive preparation after ${action}`, () => {
    test.use({ viewport: { width: touch ? 390 : 1440, height: 900 }, hasTouch: touch, isMobile: touch });

    test('clears the completed report without moving checkbox targets', async ({ page }) => {
      const backend = await installBulkBackend(page);
      backend.entries.push({ id: 'extra', parent_id: 'root', name: 'extra.bin', kind: 'file', size: 1, etag: '"extra:1"' });
      await select(page, 'gamma.bin');
      if (action === 'Trash') await trashSelected(page);
      else await moveSelected(page);
      const report = page.getByRole('region', { name: `${action} results` });
      await expect(report.getByRole('status')).toHaveText(touch ? 'Moved to trash' : 'Moved to Destination');
      await expect(page.getByRole('checkbox', { name: 'Select gamma.bin', exact: true })).toHaveCount(0);
      await select(page, 'alpha.bin', 'beta.bin');

      const toolbar = page.getByRole('group', { name: 'Selected items' });
      const download = toolbar.getByRole('button', { name: 'Download', exact: true });
      const target = page.getByRole('checkbox', { name: 'Select extra.bin', exact: true });
      await expect(target).toBeInViewport({ ratio: 1 });
      const before = (await target.boundingBox())!;
      const requests: string[][] = [];
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      await page.route('**/archives', async route => {
        requests.push(route.request().postDataJSON().entry_ids);
        await held;
        await route.fulfill({ status: 500, json: { code: 'internal' } });
      });
      try {
        if (touch) await download.tap();
        else await download.click();
        await expect.poll(() => requests).toEqual([['alpha', 'beta']]);
        await expect(report).toHaveCount(0);
        await expect(page.getByText('Preparing download…', { exact: true })).toHaveCount(1);
        await expect(toolbar.locator('button[aria-busy="true"]')).toBeDisabled();
        expect(await target.boundingBox()).toEqual(before);
        const x = before.x + before.width / 2;
        const y = before.y + before.height / 2;
        if (touch) await page.touchscreen.tap(x, y);
        else await page.mouse.click(x, y);
        const checked = page.getByRole('table', { name: 'Files in current folder' }).locator('[data-entry-id]:has(input:checked)');
        await expect.poll(() => checked.evaluateAll(rows => rows.map(row => row.getAttribute('data-entry-id')))).toEqual(['alpha', 'beta', 'extra']);
        expect(requests).toEqual([['alpha', 'beta']]);
      } finally {
        release();
      }
      const outcome = page.getByRole('status').filter({ hasText: 'Download could not be started.' });
      await expect(outcome).toHaveCount(1);
      await expect(page.getByText('Preparing download…', { exact: true })).toHaveCount(0);
      await expect(download).toBeEnabled();
      expect(await target.boundingBox()).toEqual(before);
      if (touch) await page.getByRole('button', { name: 'Refresh folder', exact: true }).click();
      else await page.getByRole('button', { name: 'Open Destination', exact: true }).click();
      await expect(outcome).toHaveCount(0);
      await expect(toolbar).toHaveCount(0);
    });
  });
}

test('empty Files and Search tables have no selection toolbar row or cell', async ({ page }) => {
  await installBulkBackend(page);
  await page.getByRole('button', { name: 'Open Destination', exact: true }).click();
  await expect(page.getByText('This folder is empty', { exact: true })).toBeVisible();
  const filesTable = page.getByRole('table', { name: 'Files in current folder' });
  await expect(filesTable.locator(':scope > [role="row"]')).toHaveCount(0);
  await expect(filesTable.locator(':scope > [role="row"] > [role="cell"]')).toHaveCount(0);

  await page.getByRole('button', { name: 'Log out', exact: true }).click();
  await installSearchBulkBackend(page, 0);
  const results = page.getByRole('region', { name: 'Search results', exact: true });
  await expect(results).toHaveAttribute('aria-busy', 'false');
  const searchTable = page.getByRole('table', { name: 'Search matches' });
  await expect(searchTable.locator(':scope > [role="row"]')).toHaveCount(0);
  await expect(searchTable.locator(':scope > [role="row"] > [role="cell"]')).toHaveCount(0);
});

test('search selection supports pointer and keyboard ranges and clears on query or page changes', async ({ page }) => {
  await installSearchBulkBackend(page, 6, 4);
  const checkboxes = page.getByRole('table', { name: 'Search matches' }).getByRole('cell').getByRole('checkbox');
  await checkboxes.nth(0).click();
  await checkboxes.nth(2).click({ modifiers: ['Shift'] });
  await expect(page.getByText('3 selected', { exact: true })).toBeVisible();
  await checkboxes.nth(2).click({ modifiers: ['Shift'] });
  await expect(page.getByRole('region', { name: 'Search results', exact: true }).locator('input:checked')).toHaveCount(0);
  await checkboxes.nth(1).focus();
  await page.keyboard.press('Space');
  await checkboxes.nth(3).focus();
  await page.keyboard.press('Shift+Space');
  await expect(page.getByText('3 selected', { exact: true })).toBeVisible();
  await page.keyboard.press('Shift+Space');
  await expect(page.getByRole('region', { name: 'Search results', exact: true }).locator('input:checked')).toHaveCount(0);
  await checkboxes.nth(0).check();
  await page.getByRole('button', { name: 'Next page', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Search results', exact: true }).locator('input:checked')).toHaveCount(0);
  await checkboxes.nth(0).check();
  await page.getByRole('button', { name: 'Previous page', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Search results', exact: true }).locator('input:checked')).toHaveCount(0);
  await checkboxes.nth(0).check();
  await page.getByRole('searchbox').fill('match-0');
  await expect(page.getByRole('button', { name: 'Move selected', exact: true })).toHaveCount(0);
  await page.getByRole('searchbox').fill('match');
  await expect(checkboxes).toHaveCount(4);
  await page.getByRole('searchbox').fill('no-matches');
  await expect(page.getByText('No matching files or folders.')).toBeVisible();
  const header = page.getByRole('columnheader').getByRole('checkbox', { name: 'Select all loaded items', exact: true });
  await expect(header).toBeDisabled();
  await expect(header).not.toBeChecked();
});

test('search range checkboxes name duplicate files by containing folder and clear selection after stale cursor restart', async ({ page }) => {
  const backend = await installSearchBulkBackend(page, 4, 2);
  const work = page.getByRole('checkbox', { name: 'Select match.bin in Files / Work', exact: true });
  const home = page.getByRole('checkbox', { name: 'Select match.bin in Files / Home', exact: true });
  await work.check();
  await home.click({ modifiers: ['Shift'] });
  await expect(page.getByText('Loaded page only', { exact: true })).toBeVisible();
  backend.staleNext();
  await page.getByRole('button', { name: 'Next page', exact: true }).click();
  await expect(page.getByText('Files changed. Search results have been restarted.', { exact: true })).toBeVisible();
  await expect(work).not.toBeChecked();
  await expect(home).not.toBeChecked();
});

test('search moves 50 loaded matches with their ETags and shows changed locations', async ({ page }) => {
  const backend = await installSearchBulkBackend(page, 51);
  await page.getByRole('checkbox', { name: 'Select match-00.bin in Files / Work', exact: true }).check();
  await page.getByRole('checkbox', { name: 'Select all loaded items', exact: true }).click();
  await expect(page.getByText('50 selected', { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    for (const theme of ['light', 'dark']) {
      if (theme === 'dark') await page.getByRole('button', { name: 'Switch to dark mode', exact: true }).click();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.screenshot({ path: test.info().outputPath(`search-selected-${width}-${theme}.png`), animations: 'disabled' });
    }
    await page.getByRole('button', { name: 'Switch to light mode', exact: true }).click();
  }
  await moveSelected(page);
  await expect(page.getByRole('region', { name: 'Move results' }).getByText('50 items moved', { exact: true })).toBeVisible();
  expect(backend.mutations).toEqual(Array.from({ length: 50 }, (_, index) => ({ id: `match-${index}`, action: 'move', parent: 'destination', etag: `"match-${index}:1"` })));
  await expect(page.getByRole('checkbox', { name: 'Select match-00.bin in Files / Destination', exact: true })).toBeVisible();
  expect(backend.entries.find(entry => entry.id === 'match-50')!.parent_id).toBe('source-0');
});

test('search bulk retries conflicts across original folders and reconciles applied uncertain trash without replay', async ({ page }) => {
  const backend = await installSearchBulkBackend(page, 2);
  backend.failures.set('match-1', { status: 409, code: 'name_conflict' });
  await page.getByRole('checkbox', { name: 'Select all loaded items', exact: true }).click();
  await moveSelected(page);
  await expect(page.getByRole('region', { name: 'Move results' }).getByText('1 of 2 succeeded.', { exact: true })).toBeVisible();
  backend.failures.clear();
  await page.getByRole('button', { name: 'Retry failed items', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Destination', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Move here', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Move results' }).getByText(/2 items moved/)).toBeVisible();
  expect(backend.mutations.map(item => item.id)).toEqual(['match-0', 'match-1', 'match-1']);
  await page.getByRole('button', { name: 'Dismiss results', exact: true }).click();
  backend.failures.set('match-0', { status: 503, code: 'unavailable' });
  backend.appliedFailures.add('match-0');
  await page.getByRole('checkbox', { name: 'Select all loaded items', exact: true }).click();
  await trashSelected(page);
  await expect(page.getByRole('button', { name: 'Refresh before retry', exact: true })).toBeVisible();
  backend.failures.clear();
  await page.getByRole('button', { name: 'Refresh before retry', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Trash results' }).getByText(/2 items moved/)).toBeVisible();
  expect(backend.mutations.map(item => item.id)).toEqual(['match-0', 'match-1', 'match-1', 'match-0', 'match-1']);
});


test('search trash reports a folder conflict and keeps it available', async ({ page }) => {
  const backend = await installSearchBulkBackend(page, 2);
  backend.entries.push({ id: 'match-folder', parent_id: 'source-0', name: 'match-folder', kind: 'folder', etag: '"match-folder:1"' });
  backend.failures.set('match-folder', { status: 409, code: 'namespace_conflict' });
  await page.getByRole('searchbox').fill('match-');
  await page.getByRole('checkbox', { name: 'Select all loaded items', exact: true }).click();
  await trashSelected(page);
  await expect(page.getByRole('region', { name: 'Trash results' })).toContainText('This item could not be moved to trash. Refresh before retrying.');
  await expect(page.getByRole('checkbox', { name: 'Select match-folder in Files / Work', exact: true })).not.toBeChecked();
  expect(backend.mutations.map(item => item.id)).toEqual(['match-0', 'match-1', 'match-folder']);
});

test('search changes retain failures without retrying their mutations', async ({ page }) => {
  const backend = await installSearchBulkBackend(page, 2);
  backend.failures.set('match-0', { status: 409, code: 'name_conflict' });
  backend.failures.set('match-1', { status: 409, code: 'name_conflict' });
  await page.getByRole('checkbox', { name: 'Select all loaded items', exact: true }).click();
  await moveSelected(page);
  await expect(page.getByRole('region', { name: 'Move results' }).getByText('0 of 2 succeeded.', { exact: true })).toBeVisible();
  backend.failures.clear();
  await page.getByRole('searchbox').fill('alpha');
  await expect(page.getByRole('region', { name: 'Move results' })).toContainText('0 of 2 succeeded.');
  await expect(page.getByRole('button', { name: 'Retry failed items', exact: true })).toBeVisible();
  expect(backend.mutations.map(item => item.id)).toEqual(['match-0', 'match-1']);
});

for (const action of ['move', 'trash'] as const) {
  for (const boundary of ['refresh', 'folder', 'account', 'trash', 'search', 'page']) {
    test(`completed ${action} clears on ${boundary} without replay`, async ({ page }) => {
      const store = await installBulkBackend(page, true);
      await select(page, 'alpha.bin');
      if (action === 'move') await moveSelected(page);
      else await trashSelected(page);
      const report = page.getByRole('region', { name: action === 'move' ? 'Move results' : 'Trash results' });
      await expect(report.getByRole('status')).toHaveText(action === 'move' ? 'Moved to Destination' : 'Moved to trash');
      await expect(report.locator('li')).toHaveCount(0);
      await expect(report.getByRole('heading')).toHaveCount(0);
      if (boundary === 'refresh') await page.getByRole('button', { name: 'Refresh folder', exact: true }).click();
      if (boundary === 'folder') await page.getByRole('button', { name: 'Open Destination', exact: true }).click();
      if (boundary === 'account' || boundary === 'trash') await page.getByRole('button', { name: boundary === 'account' ? 'Account' : 'Trash', exact: true }).click();
      if (boundary === 'search') await page.getByRole('searchbox').fill('alpha');
      if (boundary === 'page') await page.getByRole('button', { name: 'Next page', exact: true }).click();
      await expect(report).toHaveCount(0);
      await page.getByRole('button', { name: 'Account', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Account', exact: true })).toBeVisible();
      await page.getByRole('navigation', { name: 'Storage', exact: true }).getByRole('button', { name: 'Files', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Files', exact: true })).toBeVisible();
      await expect(report).toHaveCount(0);
      expect(store.mutations.map(item => item.id)).toEqual(['alpha']);
    });
  }
}

test('unconfirmed bulk results remain reachable in other destinations without old success rows', async ({ page }) => {
  const store = await installBulkBackend(page);
  store.failures.set('beta', { status: 503, code: 'unavailable' });
  await select(page, 'alpha.bin', 'beta.bin');
  await trashSelected(page);
  await expect(page.getByRole('region', { name: 'Trash results' })).toContainText('1 of 2 succeeded. 1 unconfirmed.');
  // Absence from both checked locations must remain unconfirmed.
  store.entries.splice(store.entries.findIndex(entry => entry.id === 'beta'), 1);
  await page.getByRole('button', { name: 'Refresh before retry', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Refresh before retry', exact: true })).toBeVisible();
  for (const destination of ['Account', 'Trash', 'Files']) {
    await page.getByRole('button', { name: destination, exact: true }).click();
    const report = page.getByRole('region', { name: 'Trash results' });
    await expect(report).toBeVisible();
    await expect(report.locator('li')).toHaveCount(1);
    await expect(report.locator('li')).not.toContainText('alpha.bin');
    await expect(report.getByRole('button', { name: 'Dismiss results', exact: true })).toHaveCount(0);
  }
  expect(store.mutations.map(item => item.id)).toEqual(['alpha', 'beta']);
});

for (const scenario of ['single-success', 'large-success', 'partial-failure', 'uncertainty']) {
  test(`feedback visual comparison ${scenario}`, async ({ page }) => {
    const store = await installBulkBackend(page);
    if (scenario === 'large-success') {
      for (let index = 0; index < 60; index++) store.entries.push({ id: `batch-${index}`, parent_id: 'root', name: `batch-${index}.bin`, kind: 'file', size: 3, etag: `"batch-${index}:1"` });
      await page.getByRole('button', { name: 'Refresh folder', exact: true }).click();
    }
    if (scenario === 'partial-failure' || scenario === 'uncertainty') store.failures.set('beta', { status: scenario === 'uncertainty' ? 503 : 403, code: scenario === 'uncertainty' ? 'unavailable' : 'forbidden' });
    await select(page, 'alpha.bin');
    if (scenario !== 'single-success') {
      if (scenario === 'large-success') {
        await page.getByRole('checkbox', { name: 'Select all loaded items', exact: true }).click();
        await page.getByRole('checkbox', { name: 'Select Destination', exact: true }).uncheck();
      }
      else await select(page, 'beta.bin');
    }
    await moveSelected(page);
    const report = page.getByRole('region', { name: 'Move results' });
    if (scenario.endsWith('success')) await expect(report.getByRole('status')).toContainText(scenario === 'single-success' ? 'Moved to' : 'items moved');
    else await expect(report).toHaveAttribute('aria-busy', 'false');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      for (const theme of ['light', 'dark']) {
        if (theme === 'dark') await page.getByRole('button', { name: 'Switch to dark mode', exact: true }).click();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        await page.screenshot({ path: test.info().outputPath(`feedback-${scenario}-${width}-${theme}.png`), fullPage: true, animations: 'disabled' });
      }
      await page.getByRole('button', { name: 'Switch to light mode', exact: true }).click();
    }
  });
}
