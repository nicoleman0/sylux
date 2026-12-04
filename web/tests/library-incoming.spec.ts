import { expect, test, type Page, type Route } from '@playwright/test';
import type { SharedRoot } from '../src/lib/direct-grants';

const owned = { id: 'owned', name: 'My library', kind: 'folder', parent_id: null, etag: '"owned:1"' };
const folder: SharedRoot = {
  entry: { id: 'project', name: 'Shared project', kind: 'folder', parent_id: null, etag: '"project:1"' },
  owner: 'sender', grant_id: 'a'.repeat(32), permission: 'read',
};
const file: SharedRoot = {
  entry: { id: 'brief', name: 'Shared brief.txt', kind: 'file', parent_id: null, etag: '"brief:1"', size: 12 },
  owner: 'sender', grant_id: 'b'.repeat(32), permission: 'read',
};
const bundle: SharedRoot = {
  entry: { id: 'bundle', name: 'Shared bundle', kind: 'folder', parent_id: null, etag: '"bundle:1"' },
  owner: 'another-sender', grant_id: 'c'.repeat(32), permission: 'read',
};

const heading = (page: Page) => page.getByRole('heading', { name: 'Libraries', level: 1 });
const section = (page: Page) => page.getByRole('region', { name: 'Shared with me', exact: true });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

async function install(page: Page, incoming: (route: Route, account: string) => Promise<void>, ownsLibrary = false) {
  let account = '';
  await page.route('**/*', route => {
    const { pathname } = new URL(route.request().url());
    const json = (value: unknown, status = 200) => route.fulfill({ json: value, status });
    switch (pathname) {
      case '/instance': return json({ name: 'Sylux' });
      case '/auth/csrf': return json({ csrf_token: 'fixture' });
      case '/auth/local':
        account = route.request().postDataJSON().handle;
        return json({ account_id: account, handle: account, role: 'user', csrf_token: 'fixture' });
      case '/auth/logout': return route.fulfill({ status: 204 });
      case '/share-links': return json([]);
      case '/libraries':
      case '/folders/owned/path': return json({ items: ownsLibrary ? [owned] : [] });
      case '/folders/owned/children': return json({ items: [], next_cursor: null, has_more: false });
      case '/shared': return incoming(route, account);
      case `/shared/grants/${folder.grant_id}/folders/project/path`: return json({ items: [folder.entry] });
      case `/shared/grants/${folder.grant_id}/folders/project/children`:
        return json({ items: [{ ...file.entry, name: 'Folder contents.txt', parent_id: 'project' }], next_cursor: null, has_more: false });
      case `/shared/grants/${file.grant_id}/entries/brief`: return json({ entry: file.entry, location: [] });
      case `/shared/grants/${file.grant_id}/entries/brief/content`: return route.fulfill({ body: 'Shared text.', contentType: 'text/plain' });
      default: return route.continue();
    }
  });
  await page.goto('/#libraries');
}

async function signIn(page: Page, name = 'reader') {
  await page.getByLabel('Account name', { exact: true }).fill(name);
  await page.getByLabel('Password', { exact: true }).fill('fixture password');
  await button(page, 'Sign in').click();
  await expect(heading(page)).toBeFocused();
}

test('a successful empty read leaves the empty Libraries view', async ({ page }) => {
  await install(page, route => route.fulfill({ json: { items: [] } }));
  const read = page.waitForResponse(response => new URL(response.url()).pathname === '/shared');
  await signIn(page);
  await read;
  await expect(section(page)).toHaveCount(0);
  await expect(page.getByText('Create a library to store your files and folders.')).toBeVisible();
  await expect(button(page, 'New library')).toBeEnabled();
});

test('several incoming items and owned libraries open from their respective lists', async ({ page }) => {
  await install(page, route => route.fulfill({ json: { items: [folder, file, bundle] } }), true);
  await signIn(page);
  await expect(page.getByRole('list', { name: 'Libraries', exact: true }).getByRole('link')).toHaveText(owned.name);
  await expect(section(page).getByRole('link')).toHaveCount(3);
  await expect(section(page).getByRole('link', { name: folder.entry.name })).toHaveAccessibleDescription('Shared by sender');
  await section(page).getByRole('link', { name: folder.entry.name }).press('Enter');
  await expect(page.getByRole('heading', { name: folder.entry.name, level: 1 })).toBeFocused();
  await expect(page.getByRole('link', { name: 'Folder contents.txt' })).toBeVisible();
  await page.goBack();
  await expect(heading(page)).toBeFocused();
  await section(page).getByRole('link', { name: file.entry.name }).press('Enter');
  await expect(page.getByRole('dialog', { name: `Preview ${file.entry.name}`, exact: true }).getByText('Shared text.')).toBeVisible();
  await page.goBack();
  await expect(heading(page)).toBeFocused();
  await expect(section(page).getByRole('link')).toHaveCount(3);
});

test('a slow or failed incoming read leaves the Libraries actions usable and supports retry', async ({ page }) => {
  const held = Promise.withResolvers<void>();
  let reads = 0;
  await install(page, async route => {
    if (++reads === 1) {
      await held.promise;
      return route.fulfill({ status: 503, json: { code: 'unavailable' } });
    }
    return route.fulfill({ json: { items: [file] } });
  }, true);
  try {
    await signIn(page);
    await expect(section(page).getByRole('status')).toHaveText('Loading shared items…');
    await expect(page.getByRole('link', { name: owned.name })).toBeEnabled();
    await button(page, 'New library').press('Enter');
    await expect(page.getByRole('dialog', { name: 'New library' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(button(page, 'New library')).toBeFocused();
    await expect(button(page, 'Refresh shared items')).toHaveAttribute('aria-busy', 'true');
    await button(page, 'Refresh shared items').press('Enter');
    expect(reads).toBe(1);
  } finally {
    held.resolve();
  }
  await expect(section(page).getByRole('alert')).toHaveText('Could not load shared items.');
  await expect(section(page).getByRole('status')).toHaveCount(0);
  await button(page, 'Refresh shared items').press('Enter');
  await expect(section(page).getByRole('link', { name: file.entry.name })).toBeVisible();
  await expect(button(page, 'Refresh shared items')).toBeFocused();
  expect(reads).toBe(2);
});

test('each normal Libraries read removes a revoked share and preserves the other rows', async ({ page }) => {
  let items = [folder, file];
  await install(page, route => route.fulfill({ json: { items } }));
  await signIn(page);
  await expect(section(page).getByRole('link')).toHaveCount(2);
  items = [file];
  await button(page, 'Refresh shared items').press('Enter');
  await expect(section(page).getByRole('link')).toHaveText([/Shared brief/]);
  items = [];
  await button(page, 'Refresh shared items').press('Enter');
  await expect(section(page)).toHaveCount(0);
  await expect(heading(page)).toBeFocused();
  items = [folder];
  await button(page, 'Libraries').press('Enter');
  await section(page).getByRole('link', { name: folder.entry.name }).press('Enter');
  await expect(page.getByRole('heading', { name: folder.entry.name, level: 1 })).toBeVisible();
  items = [];
  const read = page.waitForResponse(response => new URL(response.url()).pathname === '/shared');
  await page.goBack();
  await read;
  await expect(heading(page)).toBeFocused();
  await expect(section(page)).toHaveCount(0);
});

test('sign-out aborts an incoming read and a late response cannot reach the next account', async ({ page }) => {
  const held = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<void>();
  await install(page, async (route, account) => {
    if (account === 'reader') {
      await held.promise;
      try { await route.fulfill({ json: { items: [folder] } }); }
      finally { settled.resolve(); }
      return;
    }
    return route.fulfill({ json: { items: [bundle] } });
  });
  const started = page.waitForRequest(request => new URL(request.url()).pathname === '/shared');
  try {
    await signIn(page);
    const oldRequest = await started;
    const aborted = page.waitForEvent('requestfailed', request => request === oldRequest);
    await button(page, 'Log out').click();
    await aborted;
    await expect(button(page, 'Sign in')).toBeVisible();
    await expect(section(page)).toHaveCount(0);
    await signIn(page, 'next-reader');
    await expect(section(page).getByRole('link', { name: bundle.entry.name })).toBeVisible();
  } finally {
    held.resolve();
  }
  await settled.promise;
  await expect(section(page).getByRole('link')).toHaveText([/Shared bundle/]);
});

test('reselecting Libraries supersedes an incoming read from the previous visit', async ({ page }) => {
  const held = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<void>();
  let reads = 0;
  await install(page, async route => {
    if (++reads === 1) {
      await held.promise;
      try { await route.fulfill({ json: { items: [folder] } }); }
      finally { settled.resolve(); }
      return;
    }
    return route.fulfill({ json: { items: [bundle] } });
  });
  const started = page.waitForRequest(request => new URL(request.url()).pathname === '/shared');
  try {
    await signIn(page);
    const first = await started;
    const aborted = page.waitForEvent('requestfailed', request => request === first);
    await button(page, 'Libraries').press('Enter');
    await aborted;
    await expect(section(page).getByRole('link', { name: bundle.entry.name })).toBeVisible();
  } finally {
    held.resolve();
  }
  await settled.promise;
  await expect(section(page).getByRole('link')).toHaveText([/Shared bundle/]);
});
