import { expect, test, type Page, type Route, type TestInfo } from '@playwright/test';
import { folderSortHeader } from './fixtures/folder-sort';
import { blankPdf } from './fixtures/pdf-fixtures';

const root = { id: 'root', name: 'Files', kind: 'folder', parent_id: null, etag: '"root:1"' };
const projects = { id: 'projects', name: 'Projects', kind: 'folder', parent_id: 'root', etag: '"projects:1"' };
const entry = (id: string, name: string, parent_id = 'root') => ({ id, name, parent_id, kind: 'file', etag: '"entry:1"', size: 4 });
const list = (items: unknown[]) => ({ items, next_cursor: null, has_more: false });

type Frame = {
  heading: string; content: boolean; pendingCopy: string[]; busy: boolean; ms: number;
  location: string; marker: string; text: string; geometry: number[]; inert: boolean;
  controls: {
    label: string; disabled: boolean; ariaDisabled: string | null; opacity: string;
    color: string; background: string; borderColors: string[];
  }[];
};
declare global {
  interface Window { routeFrames: Frame[]; sampleBlankRoute: boolean; }
}

async function fixture(page: Page, role = 'user') {
  let owner = 'owner';
  await page.route('**/*', async route => {
    const path = new URL(route.request().url()).pathname;
    switch (path) {
      case '/instance': return route.fulfill({ json: { name: 'Sylux' } });
      case '/instance/appearance': return route.fulfill({ json: {} });
      case '/auth/csrf': return route.fulfill({ json: { csrf_token: 'csrf' } });
      case '/auth/local':
        owner = route.request().postDataJSON().handle;
        return route.fulfill({ json: { account_id: owner, handle: owner, role, csrf_token: 'csrf' } });
      case '/accounts': return route.fulfill({ json: [{ account_id: owner, handle: owner, role, enabled: true }] });
      case '/accounts/usage': return route.fulfill({ json: { accounts: [{ account_id: owner, files_bytes: 1536, trash_bytes: 4 }], volume: null } });
      case '/share-links': return route.fulfill({ json: [] });
      case '/entries/root/sharing-status':
      case '/entries/projects/sharing-status': return route.fulfill({ json: { named: false, public_link_expires_at: null } });
      case '/auth/logout': return route.fulfill({ json: {} });
      case '/libraries': return route.fulfill({ json: { items: [root] } });
      case '/shared': return route.fulfill({ json: { items: [] } });
      case '/folders/root/path': return route.fulfill({ json: { items: [root] } });
      case '/folders/root/children': return route.fulfill({ json: list([projects, entry('notes', `${owner}-notes.txt`)]) });
      case '/folders/projects/path': return route.fulfill({ json: { items: [root, projects] } });
      case '/folders/projects/children': return route.fulfill({ json: list([entry('project', 'project.txt', 'projects')]) });
      case '/trash': return route.fulfill({ json: list([{ ...entry('deleted', 'deleted.txt'), library_name: 'Files', original_path: [] }]) });
      case '/sharing/outgoing': return route.fulfill({ json: { grants: [], publications: [] } });
      case '/me/usage': return route.fulfill({ json: { files_bytes: owner === 'owner' ? 1536 : 2048, trash_bytes: 4 } });
      default: return route.continue();
    }
  });
  await page.addInitScript(() => {
    window.routeFrames = [];
    const sample = (ms: number) => {
      const main = document.getElementById('main-content');
      const heading = main?.querySelector('h1');
      if (main && (heading || window.sampleBlankRoute)) {
        const scope = heading?.closest<HTMLElement>('.files-content, .trash-content, .account-content, .settings-content, .libraries-content') ?? main;
        const content = scope.querySelector('.route-placeholder, .file-row, .trash-row, .account-details, .account-row, [aria-label="Libraries"] li, form');
        const incoming = scope.querySelector('[aria-labelledby="library-incoming-title"]');
        const pendingCopy = [...main.querySelectorAll('#route-status, [role=status], .usage-details dd, .list-summary, .volume-value')]
          .filter(element => {
            const box = element.getBoundingClientRect();
            const style = getComputedStyle(element);
            return !incoming?.contains(element) &&
              box.width > 1 && box.height > 1 && style.visibility === 'visible' && style.opacity !== '0';
          })
          .map(element => element.textContent?.trim() ?? '')
          .filter(copy => /Loading|Opening|Searching|Refreshing/.test(copy));
        const bounds = (element: Element | null | undefined) => {
          const rect = element?.getBoundingClientRect();
          return rect ? [rect.x, rect.y, rect.width, rect.height] : [];
        };
        const controls = [...scope.querySelectorAll('a[href], button, input, select, textarea, [role=button], [role=checkbox]')].flatMap(element => {
          const box = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          if (box.width <= 1 || box.height <= 1 || style.visibility !== 'visible') return [];
          return [{
            label: element.getAttribute('aria-label') ?? element.textContent?.trim() ?? '',
            disabled: element.matches(':disabled'),
            ariaDisabled: element.getAttribute('aria-disabled'),
            opacity: style.opacity,
            color: style.color,
            background: style.backgroundColor,
            borderColors: [style.borderTopColor, style.borderRightColor, style.borderBottomColor, style.borderLeftColor],
          }];
        });
        window.routeFrames.push({
          heading: heading?.textContent?.trim() ?? '',
          content: !!content?.getBoundingClientRect().height,
          pendingCopy,
          busy: scope.getAttribute('aria-busy') === 'true' || [...scope.querySelectorAll('[aria-busy=true]')]
            .some(element => !incoming?.contains(element)),
          inert: scope.hasAttribute('inert'),
          location: document.querySelector('[data-slot="workspace-location-label"]')?.textContent?.trim() ?? '',
          marker: content?.textContent?.trim() ?? '',
          text: scope.innerText,
          controls,
          geometry: [...bounds(scope), ...bounds(heading), ...bounds(content)],
          ms,
        });
      }
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
}

async function login(page: Page, owner = 'owner') {
  await page.getByLabel('Account name', { exact: true }).fill(owner);
  await page.getByLabel('Password', { exact: true }).fill('password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

async function sidebar(page: Page, destination: string, narrow = false, beforeEnter?: () => Promise<void>) {
  if (narrow) {
    await page.getByRole('button', { name: 'Toggle Sidebar', exact: true }).click();
    const sheet = page.locator('[data-mobile="true"][data-state="open"]');
    await sheet.evaluate(element => Promise.allSettled(element.getAnimations().map(animation => animation.finished)));
  }
  const button = page.getByRole('button', { name: destination, exact: true });
  await button.focus();
  await beforeEnter?.();
  await page.keyboard.press('Enter');
}

async function recordFast(page: Page, info: TestInfo, label: string, destination: string, content: string, action: () => Promise<unknown>) {
  await page.evaluate(() => { window.routeFrames = []; });
  await action();
  await expect(page.getByRole('heading', { level: 1, name: destination, exact: true })).toBeFocused();
  await expect(page.getByText(content, { exact: true })).toBeVisible();
  const frames = await page.evaluate(() => new Promise<Frame[]>(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(window.routeFrames)));
  }));
  await info.attach(label, { body: JSON.stringify(frames, null, 2), contentType: 'application/json' });
  expect(frames.some(frame => frame.heading === destination && !frame.busy)).toBe(true);
  expect(frames.filter(frame => !frame.content || frame.pendingCopy.length)).toEqual([]);
}

const destinations = [
  { hash: 'files/root', heading: 'Files', content: 'owner-notes.txt' },
  { hash: 'files/projects', heading: 'Projects', content: 'project.txt' },
  { hash: 'trash', heading: 'Trash', content: 'deleted.txt' },
  { hash: 'account', heading: 'Account', content: '1.5 KB' },
];

for (const width of [1280, 390]) for (const theme of ['light', 'dark'] as const) {
  test(`fast cold and warm route frames at ${width}px in ${theme}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 850 });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    await fixture(page);
    for (const { hash, heading, content } of [...destinations].reverse()) {
      await page.goto(`/#${hash}`);
      await recordFast(page, info, `cold-${heading}`, heading, content, () => login(page));
      if (heading !== 'Files') await page.reload();
    }
    await recordFast(page, info, 'warm-folder', 'Projects', 'project.txt', async () => {
      await page.getByRole('button', { name: 'Open Projects', exact: true }).focus();
      await page.keyboard.press('Enter');
    });
    for (const { heading, content } of [destinations[2], destinations[3], destinations[0]]) {
      await recordFast(page, info, `warm-${heading}`, heading, content, () => sidebar(page, heading, width === 390));
    }
    for (const { heading, content } of [destinations[3], destinations[2], destinations[1]]) {
      await recordFast(page, info, `back-${heading}`, heading, content, () => page.goBack());
    }
    for (const { heading, content } of [destinations[2], destinations[3], destinations[0]]) {
      await recordFast(page, info, `forward-${heading}`, heading, content, () => page.goForward());
    }
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('button', { name: 'Open Projects', exact: true })).toBeFocused();
    await page.screenshot({ path: info.outputPath('keyboard-focus.png') });
  });
}

async function hold(page: Page, url: string) {
  let request: Route | undefined;
  await page.route(url, route => { request = route; }, { times: 1 });
  return async () => {
    await expect.poll(() => !!request).toBe(true);
    return request!;
  };
}

for (const moveAway of [false, true]) {
  test(`queued heading arrow ${moveAway ? 'does not steal moved focus' : 'focuses the loaded row'}`, async ({ page }) => {
    await fixture(page);
    const deferred = await hold(page, '**/folders/root/children?*');
    await page.goto('/#files/root'); await login(page);
    const request = await deferred();
    const heading = page.getByRole('heading', { level: 1, name: 'Files', exact: true });
    await heading.focus();
    await page.keyboard.press('ArrowDown');
    const logout = page.getByRole('button', { name: 'Log out', exact: true });
    if (moveAway) await logout.focus();
    await request.fulfill({ json: list([projects]) });
    const row = page.getByRole('button', { name: 'Open Projects', exact: true });
    await expect(row).toBeVisible();
    if (moveAway) await expect(logout).toBeFocused();
    else {
      await expect(row).toBeFocused();
      await expect(row).toHaveCSS('outline-style', 'solid');
    }
  });
}

for (const theme of ['light', 'dark'] as const) for (const outcome of ['empty', '503'] as const) {
  test(`warm Trash retains Files until ${outcome} in ${theme}`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: theme });
    await fixture(page); await page.goto('/#files/root'); await login(page);
    const heading = page.getByRole('heading', { level: 1, name: 'Files', exact: true });
    await expect(heading).toBeFocused();
    await expect(page.getByText('owner-notes.txt', { exact: true })).toBeVisible();
    await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
    await page.evaluate(() => document.fonts.ready);
    await page.locator('.files-content').evaluate(element =>
      Promise.allSettled(element.getAnimations({ subtree: true }).map(animation => animation.finished)));
    const emptyCopy = page.getByText('Trash is empty!', { exact: true });
    const emptyStatus = page.getByRole('status').filter({ hasText: /^Trash is empty!$/ });
    const trashHeading = page.getByRole('heading', { level: 1, name: 'Trash', exact: true });
    const baseline = await page.evaluate(() => new Promise<Frame>(resolve => {
      window.routeFrames = [];
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(window.routeFrames.at(-1)!)));
    }));
    await page.screenshot({ path: info.outputPath('files-before.png') });
    const deferred = await hold(page, '**/trash?*');
    await sidebar(page, 'Trash');
    const request = await deferred();
    const status = page.locator('#route-status');
    await expect(status).toHaveText('Opening Trash…');
    await expect(status).toHaveAttribute('aria-live', 'polite');
    await expect(status).toHaveAttribute('aria-atomic', 'true');
    await expect(status).toHaveCSS('position', 'absolute');
    await expect(status).toHaveCSS('height', '1px');
    await expect(page.locator('.files-content')).toHaveAttribute('inert', '');
    await expect(page.locator('.files-content')).toContainText('owner-notes.txt');
    const trigger = page.getByRole('button', { name: 'Trash', exact: true });
    await expect(trigger).toHaveAttribute('aria-busy', 'true');
    if (outcome === '503') {
      await page.locator('button[aria-label="Open Projects"]').evaluate(element => (element as HTMLElement).focus());
      await expect(trigger).toBeFocused();
      const repeated: string[] = [];
      page.on('request', request => {
        if (new URL(request.url()).pathname === '/trash') repeated.push(request.url());
      });
      await page.keyboard.press('Enter');
      await expect(status).toHaveText('Opening Trash…');
      expect(repeated).toEqual([]);
    }
    await expect(emptyCopy).toHaveCount(0);
    await expect(trashHeading).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('files-held.png') });
    const frames = await page.evaluate(() => window.routeFrames);
    const retained = frames.slice(frames.findIndex(frame => frame.inert));
    expect(retained.length).toBeGreaterThan(1);
    await info.attach('held-frames', { body: JSON.stringify({ baseline, retained }, null, 2), contentType: 'application/json' });
    for (const frame of retained) {
      expect(frame).toMatchObject({
        heading: 'Files', content: true, inert: true, pendingCopy: [],
        location: baseline.location, marker: baseline.marker, text: baseline.text,
        geometry: baseline.geometry, controls: baseline.controls,
      });
    }
    if (outcome === '503') {
      await request.fulfill({ status: 503 });
      await expect(page.getByRole('alert')).toHaveText('Could not load trash. Try again.');
      await expect(trashHeading).toBeVisible();
      await expect(page.locator('.files-content')).toHaveCount(0);
      await expect(emptyCopy).toHaveCount(0);
      await expect(status).toBeEmpty();
      const retry = page.getByRole('button', { name: 'Try again', exact: true });
      await expect(retry).toBeEnabled();
      await expect(retry).toBeFocused();
      await page.screenshot({ path: info.outputPath('trash-failed.png') });
      const retryDeferred = await hold(page, '**/trash?*');
      await page.keyboard.press('Enter');
      const retryRequest = await retryDeferred();
      await expect(page.getByRole('region', { name: 'Trash', exact: true })).toHaveAttribute('aria-busy', 'true');
      await expect(page.getByText('Loading trash…', { exact: true })).toBeVisible();
      await expect(emptyCopy).toHaveCount(0);
      await page.screenshot({ path: info.outputPath('trash-retrying.png') });
      await retryRequest.fulfill({ json: list([]) });
    } else {
      await request.fulfill({ json: list([]) });
    }
    await expect(emptyStatus).toBeVisible();
    await expect(emptyCopy).toHaveCount(1);
    await expect(page.locator('.files-content')).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(status).toBeEmpty();
    await expect(trashHeading).toBeFocused();
    await page.screenshot({ path: info.outputPath('trash-empty.png') });
    await expect(trashHeading).toBeFocused();
  });
}

for (const ending of ['sign-out', 'expired'] as const) {
  test(`late private navigation cannot survive ${ending} and a replacement account`, async ({ page }) => {
    await fixture(page); await page.goto('/#files/root'); await login(page);
    await expect(page.getByText('owner-notes.txt', { exact: true })).toBeVisible();
    const deferred = await hold(page, '**/trash?*');
    await sidebar(page, 'Trash');
    const request = await deferred();
    const canceled = page.waitForEvent('requestfailed', value => new URL(value.url()).pathname === '/trash');
    if (ending === 'sign-out') await page.getByRole('button', { name: 'Log out', exact: true }).click();
    else {
      await page.route('**/me/usage', route => route.fulfill({ status: 401, json: { code: 'unauthorized' } }), { times: 1 });
      await sidebar(page, 'Account');
    }
    await canceled;
    await expect(page.getByLabel('Account name', { exact: true })).toBeFocused();
    await expect(page.locator('.file-row, .trash-row')).toHaveCount(0);
    if (ending === 'expired') await expect(page.getByText('Your session ended. Sign in again to continue.')).toBeVisible();
    await login(page, 'other');
    if (ending === 'expired') {
      await expect(page.getByRole('heading', { name: 'Libraries', exact: true })).toBeFocused();
      await sidebar(page, 'Files');
    } else {
      await expect(page.getByRole('heading', { name: 'Files', exact: true })).toBeFocused();
    }
    await expect(page.getByText('other-notes.txt', { exact: true })).toBeVisible();
    await request.fulfill({ json: list([{ ...entry('private', 'private-trash.txt'), library_name: 'Files', original_path: [] }]) });
    await expect(page.getByText('private-trash.txt', { exact: true })).toHaveCount(0);
    await expect(page.getByText('owner-notes.txt', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Files', exact: true })).toBeFocused();
  });
}

test('Back closes idle sharing and defers navigation while an uncertain link can be checked', async ({ page }) => {
  await fixture(page); await page.goto('/#account'); await login(page);
  await expect(page.getByRole('heading', { name: 'Account', exact: true })).toBeFocused();
  await page.route('**/share-links', route => route.fulfill({ json: [] }));
  const openShare = async () => {
    await sidebar(page, 'Files');
    await page.getByRole('button', { name: 'Options for owner-notes.txt', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Share', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Share owner-notes.txt', exact: true });
    await expect(dialog).toBeVisible();
    return dialog;
  };

  const idle = await openShare();
  await page.goBack();
  await expect(idle).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Account', exact: true })).toBeFocused();
  const dialog = await openShare();
  const deferred = await hold(page, '**/share-links');
  await dialog.getByRole('button', { name: 'Create link', exact: true }).click();
  const request = await deferred();
  await page.goBack();
  await expect(dialog).toBeVisible();
  await request.fulfill({ status: 503 });
  await expect(dialog).toContainText('Could not confirm the new link.');
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Account', exact: true })).toBeFocused();
});

test('toolbar Refresh recovers a failed folder route and restores listing controls', async ({ page }) => {
  await fixture(page);
  let failures = 1;
  await page.route('**/folders/projects/children**', route => {
    if (failures-- > 0) return route.fulfill({ status: 503, json: { code: 'unavailable' } });
    return route.fulfill({ json: list([entry('project', 'project.txt', 'projects')]) });
  });
  await page.goto('/#files/root'); await login(page);
  await expect(page.getByText('owner-notes.txt', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Open Projects', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Could not load this folder. Check your connection and try again.');
  const refresh = page.locator('button[aria-label="Refresh folder"]');
  const sort = folderSortHeader(page, 'Name');
  const retry = await hold(page, '**/folders/projects/children**');
  await expect(sort).toHaveCount(0);
  await expect(page.locator('.files-content .list-summary')).toHaveCount(0);
  await refresh.click();
  const request = await retry();
  await expect(page.locator('#route-status')).toHaveText('Opening files…');
  await expect(page.locator('.files-content')).toHaveAttribute('inert', '');
  await expect(page.locator('.files-content [role=alert]')).toContainText('Could not load this folder.');
  await expect(refresh).toBeEnabled();
  await expect(sort).toHaveCount(0);
  await expect(page.locator('.files-content .list-summary')).toHaveCount(0);
  await request.fulfill({ json: list([entry('project', 'project.txt', 'projects')]) });
  await expect(page.getByText('project.txt', { exact: true })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByLabel('Search files and folders')).toBeEnabled();
  await expect(page.getByRole('button', { name: 'New folder', exact: true })).toBeEnabled();
  await expect(page.locator('#choose-file')).toBeEnabled();
  await expect(sort.getByRole('button')).toBeEnabled();
  await expect(sort).toHaveAttribute('aria-sort', 'ascending');
  await expect(page.locator('.files-content .list-summary')).toHaveText('1 item');
  await page.goBack();
  await expect(page.getByText('owner-notes.txt', { exact: true })).toBeVisible();
});

test('failed toolbar Refresh keeps route feedback actionable for Try again', async ({ page }) => {
  await fixture(page);
  let failures = 2;
  await page.route('**/folders/projects/children**', route => {
    if (failures-- > 0) return route.fulfill({ status: 503, json: { code: 'unavailable' } });
    return route.fulfill({ json: list([entry('project', 'project.txt', 'projects')]) });
  });
  await page.goto('/#files/root'); await login(page);
  await expect(page.getByText('owner-notes.txt', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Open Projects', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Could not load this folder. Check your connection and try again.');
  await page.getByRole('button', { name: 'Refresh folder', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Could not load this folder. Check your connection and try again.');
  await expect(page.getByLabel('Search files and folders')).toBeDisabled();
  await expect(page.getByRole('button', { name: 'New folder', exact: true })).toBeDisabled();
  await expect(page.locator('#choose-file')).toBeDisabled();
  await expect(folderSortHeader(page, 'Name')).toHaveCount(0);

  await page.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(page.getByText('project.txt', { exact: true })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByLabel('Search files and folders')).toBeEnabled();
  await expect(page.getByRole('button', { name: 'New folder', exact: true })).toBeEnabled();
  await expect(page.locator('#choose-file')).toBeEnabled();
  await expect(folderSortHeader(page, 'Name').getByRole('button')).toBeEnabled();
  await page.goBack();
  await expect(page.getByText('owner-notes.txt', { exact: true })).toBeVisible();
});

const warmRoutes = [
  { heading: 'Settings', path: '/accounts/usage', json: { accounts: [{ account_id: 'owner', files_bytes: 1536, trash_bytes: 4 }], volume: null }, marker: 'owner' },
  { heading: 'Account', path: '/me/usage', json: { files_bytes: 1536, trash_bytes: 4 }, marker: 'owner' },
  { heading: 'Trash', path: '/trash', json: list([{ ...entry('deleted', 'deleted.txt'), library_name: 'Files', original_path: [] }]), marker: 'deleted.txt' },
  { heading: 'Libraries', path: '/libraries', json: { items: [root] }, marker: 'Files' },
  { heading: 'Files', path: '/folders/root/children', json: list([entry('notes', 'owner-notes.txt'), projects]), marker: 'owner-notes.txt' },
];

async function writableSharedFixture(page: Page, withPdf = false) {
  const shared = { ...root, id: 'shared-folder', name: 'Field work' };
  const pdf = entry('shared-pdf', 'field-notes.pdf', shared.id);
  const files = [entry('shared-notes', 'shared-notes.txt', shared.id)];
  if (withPdf) {
    files.push(pdf);
    const pdfPath = '**/shared/grants/grant/entries/shared-pdf';
    await page.route(pdfPath, route => route.fulfill({ json: { entry: pdf, location: [shared] } }));
    await page.route(`${pdfPath}/content`, route => route.fulfill({ body: blankPdf(), contentType: 'application/pdf' }));
  }
  let pathReads = 0;
  await page.route('**/shared', route => route.fulfill({ json: { items: [{ entry: shared, owner: 'alex', grant_id: 'grant', permission: 'write' }] } }));
  await page.route('**/shared/grants/grant/folders/shared-folder/path', route => {
    pathReads++;
    return route.fulfill({ json: { items: [shared], permission: 'write', permission_version: 1 } });
  });
  await page.route('**/shared/grants/grant/folders/shared-folder/children?*', route => route.fulfill({ json: list(files) }));
  return () => pathReads;
}

for (const width of [1280, 390]) for (const theme of ['light', 'dark'] as const) {
  test(`warm route frames stay steady at ${width}px in ${theme}`, async ({ page }, info) => {
    test.setTimeout(40_000);
    await page.setViewportSize({ width, height: 850 });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'no-preference' });
    await fixture(page, 'administrator');
    await writableSharedFixture(page);
    const publicLinksUnavailable = width === 1280 && theme === 'dark';
    if (publicLinksUnavailable) {
      await page.route('**/share-links', route => route.fulfill({ status: 503 }));
      await page.route('**/entries/root/sharing-status', route => route.fulfill({ status: 503 }));
    }
    await page.goto('/#files/root'); await login(page);
    await expect(page.getByText('owner-notes.txt', { exact: true })).toBeVisible();
    if (publicLinksUnavailable) await expect(page.getByText(/^Could not check public links/)).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    let source = 'Files';
    const transitions = [...warmRoutes, { ...warmRoutes[0], fromShared: true }, warmRoutes[4]];
    for (const delay of [60, 215, 500]) for (const transition of transitions) {
      const { heading, path, json, marker } = transition;
      if ('fromShared' in transition) {
        await sidebar(page, 'Shared with me', width === 390);
        await page.getByRole('link', { name: 'Field work' }).click();
        for (const name of ['New folder', 'Choose files', 'Choose folder']) {
          await expect(page.getByRole('button', { name, exact: true })).toBeEnabled();
        }
        await expect(page.getByText('shared-notes.txt')).toBeVisible();
        source = 'Field work';
      }
      const capture = delay === 500 && (source === 'Libraries' || source === 'Field work');
      await page.route(url => url.pathname === path, async route => {
        await new Promise(resolve => setTimeout(resolve, delay));
        if (capture) await page.screenshot({ path: info.outputPath(`${source}-held.png`) });
        await route.fulfill({ json });
      }, { times: 1 });
      await page.mouse.move(width - 2, 2);
      if (capture && width === 390) await page.screenshot({ path: info.outputPath(`${source}-before.png`) });
      await sidebar(page, heading, width === 390, async () => {
        await page.evaluate(async () => {
          const workspace = document.querySelector('#main-content');
          await Promise.allSettled(workspace?.getAnimations({ subtree: true }).map(animation => animation.finished) ?? []);
          window.routeFrames = [];
          window.sampleBlankRoute = true;
          await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        });
        if (capture && width !== 390) await page.screenshot({ path: info.outputPath(`${source}-before.png`) });
      });
      await expect(page.getByRole('heading', { name: heading, exact: true, level: 1 })).toBeFocused();
      const frames = await page.evaluate(() => new Promise<Frame[]>(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(window.routeFrames)));
      }));
      await info.attach(`${delay}ms-${source}-to-${heading}`, { body: JSON.stringify(frames), contentType: 'application/json' });
      const firstDestination = frames.findIndex(frame => frame.heading === heading);
      expect(firstDestination).toBeGreaterThan(0);
      const old = frames.slice(0, firstDestination);
      const pending = old.filter(frame => frame.inert);
      expect(old[0].inert).toBe(false);
      expect(pending.length).toBeGreaterThan(0);
      expect(frames[firstDestination].ms - pending[0].ms).toBeGreaterThan(delay - 36);
      expect(old[0].controls.length).toBeGreaterThan(0);
      const baseline = JSON.stringify(old[0].controls);
      const changed = old.find(frame => JSON.stringify(frame.controls) !== baseline);
      expect.soft(changed?.controls ?? old[0].controls, `${source} controls during navigation to ${heading} (${delay} ms)`).toEqual(old[0].controls);
      for (const frame of old) {
        expect(frame.heading).toBe(source);
        expect(frame.location).toBe(source === 'Field work' ? 'Shared with me' : source);
        expect(frame.text).toBe(old[0].text);
        expect(frame.geometry).toEqual(old[0].geometry);
      }
      for (const frame of frames.slice(firstDestination)) {
        expect(frame.heading).toBe(heading);
        expect(frame.location).toBe(heading);
        expect(frame.marker).toContain(marker);
        expect(frame.busy || frame.inert).toBe(false);
      }
      expect(frames.filter(frame => !frame.content || frame.pendingCopy.length)).toEqual([]);
      if (heading === 'Libraries') await expect(page.getByRole('region', { name: 'Shared with me' }).getByRole('link', { name: 'Field work' })).toBeVisible();
      if (delay === 500) await page.screenshot({ path: info.outputPath(`${heading}.png`) });
      source = heading;
    }
  });
}

test('Settings waits for the instance and shows its Reload action after a failed request', async ({ page }) => {
  await fixture(page, 'administrator'); await page.goto('/#files/root'); await login(page);
  await expect(page.getByText('owner-notes.txt', { exact: true })).toBeVisible();
  await sidebar(page, 'Settings');
  await page.getByRole('button', { name: 'Instance', exact: true }).click();
  await expect(page.getByLabel('Instance name', { exact: true })).toHaveValue('Sylux');
  await sidebar(page, 'Files');
  await expect(page.getByText('owner-notes.txt', { exact: true })).toBeVisible();
  const pending = await hold(page, '**/instance');
  await sidebar(page, 'Settings');
  const request = await pending();
  await expect(page.locator('#route-status')).toHaveText('Opening Settings…');
  await expect(page.locator('.files-content')).toContainText('owner-notes.txt');
  await expect(page.locator('.files-content')).toHaveAttribute('inert', '');
  await request.fulfill({ status: 503 });
  await expect(page.getByRole('heading', { name: 'Settings', level: 1 })).toBeFocused();
  await expect(page.getByRole('alert')).toHaveText('Could not load the instance name. Try again.');
  await page.getByRole('button', { name: 'Reload instance name' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByLabel('Instance name', { exact: true })).toHaveValue('Sylux');
});

test('superseding Settings aborts the route read and keeps the newer destination', async ({ page }) => {
  await fixture(page, 'administrator'); await page.goto('/#files/root'); await login(page);
  await expect(page.getByText('owner-notes.txt', { exact: true })).toBeVisible();
  const pending = await hold(page, '**/accounts/usage');
  await sidebar(page, 'Settings');
  const route = await pending();
  const canceled = page.waitForEvent('requestfailed', request => new URL(request.url()).pathname === '/accounts/usage');
  await sidebar(page, 'Trash');
  await canceled;
  await expect(page.getByRole('heading', { name: 'Trash', level: 1 })).toBeFocused();
  await route.fulfill({ json: { accounts: [], volume: null } });
  await expect(page.getByText('deleted.txt', { exact: true })).toBeVisible();
  await expect(page.locator('#route-status')).toBeEmpty();
});

for (const surface of [
  { hash: 'files/projects', title: 'Projects', path: '**/folders/projects/children**',
    error: 'Could not load this folder. Check your connection and try again.', success: list([entry('project', 'project.txt', 'projects')]), marker: 'project.txt' },
  { hash: 'libraries', title: 'Libraries', path: '**/libraries',
    error: 'Could not load your libraries.', success: { items: [root] }, marker: 'Files' },
]) {
  test(`${surface.title} Retry keeps its failure and keyboard focus until settlement`, async ({ page }, info) => {
    await fixture(page);
    await page.route(surface.path, route => route.fulfill({ status: 503 }), { times: 1 });
    await page.goto(`/#${surface.hash}`); await login(page);
    const retry = page.getByRole('button', { name: 'Try again', exact: true });
    await expect(page.getByText(surface.error, { exact: true })).toBeVisible();
    if (surface.title === 'Libraries') await expect(page.getByRole('button', { name: 'New library' })).toBeDisabled();
    await retry.focus();
    const requests: string[] = [];
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (path === (surface.title === 'Libraries' ? '/libraries' : '/folders/projects/children')) requests.push(path);
    });

    const failed = await hold(page, surface.path);
    await page.keyboard.press('Enter');
    const failedRequest = await failed();
    await expect(retry).toHaveAttribute('aria-busy', 'true');
    await expect(retry).toHaveAttribute('aria-disabled', 'true');
    await expect(retry).toBeFocused();
    await expect(page.getByText(surface.error, { exact: true })).toBeVisible();
    const blocked = page.locator(surface.title === 'Libraries' ? '.libraries-content [inert] button' : '.upload-toolbar[inert] button').first();
    await blocked.evaluate(element => (element as HTMLElement).focus());
    await expect(retry).toBeFocused();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Space');
    await page.screenshot({ path: info.outputPath('retry-held.png') });
    expect(requests).toHaveLength(1);
    await failedRequest.fulfill({ status: 503 });
    await expect(retry).toHaveAttribute('aria-busy', 'false');
    await expect(retry).toBeFocused();
    await expect(page.getByText(surface.error, { exact: true })).toBeVisible();

    const superseded = await hold(page, surface.path);
    await page.keyboard.press('Enter');
    const stale = await superseded();
    const canceled = page.waitForEvent('requestfailed', request => request.url() === stale.request().url());
    await sidebar(page, 'Trash');
    await canceled;
    await expect(page.getByRole('heading', { name: 'Trash', level: 1 })).toBeFocused();
    await stale.fulfill({ json: surface.success });
    await expect(page.getByRole('heading', { name: 'Trash', level: 1 })).toBeFocused();
    await expect(retry).toHaveCount(0);

    await page.route(surface.path, route => route.fulfill({ status: 503 }), { times: 1 });
    await page.goBack();
    await expect(page.getByText(surface.error, { exact: true })).toBeVisible();
    const recovered = await hold(page, surface.path);
    await retry.focus();
    await page.keyboard.press('Enter');
    const recoveredRequest = await recovered();
    await expect(retry).toBeFocused();
    await expect(retry).toHaveAttribute('aria-busy', 'true');
    await recoveredRequest.fulfill({ json: surface.success });
    await expect(retry).toHaveCount(0);
    await expect(page.getByRole('heading', { name: surface.title, level: 1 })).toBeFocused();
    if (surface.title === 'Libraries') {
      await expect(page.getByRole('link', { name: surface.marker, exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'New library' })).toBeEnabled();
    }
    else await expect(page.getByText(surface.marker, { exact: true })).toBeVisible();
  });
}

test('retained writable Shared folder blocks read and write controls without moving the workspace', async ({ page }, info) => {
  await fixture(page, 'administrator');
  const sharedReads = await writableSharedFixture(page);
  await page.goto('/#shared'); await login(page);
  await page.getByRole('link', { name: 'Field work' }).click();
  const workspace = page.locator('.files-content');
  const refresh = workspace.locator('button[aria-label="Refresh shared files"]');
  const create = workspace.locator('button').filter({ hasText: 'New folder' });
  await expect(create).toBeEnabled();
  await expect(refresh).toBeEnabled();
  const before = await workspace.boundingBox();
  const refreshBox = (await refresh.boundingBox())!;
  const createBox = (await create.boundingBox())!;
  const pending = await hold(page, '**/accounts/usage');
  await sidebar(page, 'Settings');
  const request = await pending();
  await expect(workspace).toHaveAttribute('inert', '');
  await expect(workspace.locator('h1')).toHaveText('Field work');
  expect(await workspace.boundingBox()).toEqual(before);
  await expect(create).toBeEnabled();
  const settings = page.getByRole('button', { name: 'Settings', exact: true });
  await refresh.evaluate(element => element.focus());
  await create.evaluate(element => element.focus());
  await expect(settings).toBeFocused();
  for (const box of [refreshBox, createBox]) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  // Programmatic clicks bypass inert hit testing and exercise the write guards.
  await create.evaluate(element => element.click());
  const chooserClicks = await workspace.evaluate(element => {
    let clicks = 0;
    for (const input of element.querySelectorAll('input[type=file]')) {
      input.addEventListener('click', event => { event.preventDefault(); clicks++; }, { once: true });
    }
    for (const button of element.querySelectorAll('button')) {
      if (/^Choose (files|folder)$/.test(button.textContent?.trim() ?? '')) button.click();
    }
    return clicks;
  });
  expect(chooserClicks).toBe(0);
  await expect(page.locator('[role=dialog]')).toHaveCount(0);
  expect(sharedReads()).toBe(1);
  await page.screenshot({ path: info.outputPath('shared-held.png') });
  await request.fulfill({ json: { accounts: [], volume: null } });
  await expect(page.getByRole('heading', { name: 'Settings', level: 1 })).toBeFocused();
});

for (const surface of ['New folder', 'Shared PDF'] as const) {
  for (const action of ['Escape', 'overlay click'] as const) {
    test(`retained ${surface} ignores ${action} while Back waits for Trash`, async ({ page }, info) => {
      await fixture(page);
      const pdf = surface === 'Shared PDF';
      await writableSharedFixture(page, pdf);
      await page.goto('/#trash'); await login(page);
      const trashHeading = page.getByRole('heading', { name: 'Trash', level: 1 });
      await expect(trashHeading).toBeFocused();

      // Use CSS locators for the visible portal while inert removes it from the accessibility tree.
      const dialog = page.locator('[data-slot="dialog-content"]');
      const overlay = page.locator('[data-dialog-overlay]');
      const create = page.getByRole('button', { name: 'New folder', exact: true });
      const openDialog = async () => {
        await sidebar(page, 'Shared with me');
        await page.getByRole('link', { name: 'Field work' }).click();
        if (pdf) await page.getByRole('link', { name: 'field-notes.pdf' }).click();
        else await create.click();
        await expect(dialog).toBeVisible();
        if (pdf) await expect(dialog.locator('.pdf-scroll-container')).toHaveAttribute('aria-busy', 'false');
      };
      const dismiss = async () => {
        if (action === 'Escape') await page.keyboard.press('Escape');
        else await overlay.click({ position: { x: 5, y: 5 } });
      };

      await openDialog();
      const deferred = await hold(page, '**/trash?*');
      await page.evaluate(steps => history.go(steps), pdf ? -3 : -2);
      const request = await deferred();
      await expect(dialog).toHaveAttribute('inert', '');
      await expect(dialog).toHaveAttribute('data-state', 'open');
      const workspace = page.locator('.files-content');
      await expect(workspace.locator('h1')).toHaveText(pdf ? 'field-notes.pdf' : 'Field work');

      await dismiss();
      // Give bits-ui's deferred outside handler and any closing animation time to run.
      await page.waitForTimeout(150);
      await page.screenshot({ path: info.outputPath('dialog-held.png') });
      await expect(dialog).toBeVisible();
      await expect(dialog).toHaveAttribute('data-state', 'open');
      await expect(overlay).toBeVisible();
      await expect(workspace).toHaveAttribute('inert', '');
      await expect(page).toHaveURL(/#trash$/);

      if (action === 'Escape') {
        await request.fallback();
        await expect(trashHeading).toBeFocused();
        await expect(page.getByText('deleted.txt', { exact: true })).toBeVisible();
      } else {
        await request.fulfill({ status: 503 });
        await expect(trashHeading).toBeVisible();
        await expect(page.getByRole('alert')).toHaveText('Could not load trash. Try again.');
        await expect(page.getByRole('button', { name: 'Try again', exact: true })).toBeFocused();
      }
      await expect(dialog).toHaveCount(0);
      await expect(overlay).toHaveCount(0);
      await expect(page.locator('#route-status')).toBeEmpty();
      await page.screenshot({ path: info.outputPath('trash-committed.png') });

      await openDialog();
      // The active full-window PDF covers its overlay.
      if (pdf) await page.keyboard.press('Escape');
      else await dismiss();
      await expect(dialog).toHaveCount(0);
      await expect(overlay).toHaveCount(0);
      if (pdf) await expect(page.getByRole('heading', { name: 'Field work', level: 1 })).toBeVisible();
      else await expect(create).toBeFocused();
    });
  }
}


test('skip link focuses the route heading without changing route history', async ({ page }) => {
  await fixture(page);
  await writableSharedFixture(page);
  await page.goto('/#files/projects');
  await page.route('**/entries/search?*', route => route.fulfill({ json: { items: [{ entry: entry('project', 'project.txt', 'projects'), location: [] }], next_cursor: null, has_more: false } }));
  await login(page);
  await expect(page.locator('div#main-content')).toBeVisible();
  const skip = page.getByRole('link', { name: 'Skip to content', exact: true });
  const workspace = page.locator('div#main-content');
  const heading = workspace.locator('h1[tabindex="-1"]');
  const cases = [
    { name: 'nested folder', href: /#files\/projects/, state: { destination: 'files', folder: 'projects', query: '' }, next: 'Search files and folders' },
    { name: 'active search', href: /#files\/projects\?q=project$/, state: { destination: 'files', folder: 'projects', query: 'project' }, next: 'Search files and folders' },
    { name: 'Shared', href: /#shared/, state: { destination: 'shared', folder: '', query: '' }, next: 'Refresh shared files' },
    { name: 'Trash', href: /#trash/, state: { destination: 'trash', folder: 'projects', query: '' }, next: 'Refresh trash' },
  ];
  for (const item of cases) {
    if (item.name === 'active search') {
      const search = page.getByLabel('Search files and folders', { exact: true });
      await search.fill('project'); await search.press('Enter');
    } else if (item.name === 'Shared') await sidebar(page, 'Shared with me');
    else if (item.name === 'Trash') { await sidebar(page, 'Trash'); await expect(page.getByText('deleted.txt', { exact: true })).toBeVisible(); }
    const before = await page.evaluate(() => ({ url: location.href, length: history.length }));
    await page.keyboard.press('Shift');
    await skip.focus();
    await expect(skip).toHaveCSS('outline-style', 'solid');
    await page.keyboard.press('Enter');
    await expect(heading).toBeFocused();
    await expect(heading).toHaveCSS('outline-style', 'solid');
    await expect(page).toHaveURL(item.href);
    await page.keyboard.press('Tab');
    await expect(workspace.locator(':focus')).toHaveCount(1);
    await expect(page.locator(':focus')).toHaveAccessibleName(item.next);
    expect(await page.evaluate(() => ({ url: location.href, length: history.length }))).toEqual(before);
    expect(await page.evaluate(() => { const r = history.state?.sylux; return r && { destination: r.destination, folder: r.folder, query: r.query }; })).toEqual(item.state);
  }
});

test('Back and Forward restore destination focus from an unactivated skip link', async ({ page }) => {
  await fixture(page);
  await page.goto('/#files/projects');
  await login(page);
  const filesHeading = page.getByRole('heading', { name: 'Projects', level: 1, exact: true });
  const trashHeading = page.getByRole('heading', { name: 'Trash', level: 1, exact: true });
  const skip = page.getByRole('link', { name: 'Skip to content', exact: true });
  await expect(filesHeading).toBeVisible();
  await sidebar(page, 'Trash');
  await expect(trashHeading).toBeFocused();

  await skip.focus();
  await page.evaluate(() => history.back());
  await expect(page).toHaveURL(/#files\/projects$/);
  await expect(filesHeading).toBeFocused();

  await skip.focus();
  await page.evaluate(() => history.forward());
  await expect(page).toHaveURL(/#trash$/);
  await expect(trashHeading).toBeFocused();
});

for (const action of ['stay', 'move away', 'leave and return', 'supersede'] as const) {
  test(`pending skip link owns focus only for its activation and route: ${action}`, async ({ page }) => {
    await fixture(page);
    await page.goto('/#files/projects');
    await login(page);
    const files = page.locator('.files-content');
    await expect(files.getByText('project.txt', { exact: true })).toBeVisible();

    const deferredTrash = await hold(page, '**/trash?*');
    await sidebar(page, 'Trash');
    const trashRequest = await deferredTrash();
    const skip = page.getByRole('link', { name: 'Skip to content', exact: true });
    const home = page.getByRole('link', { name: 'Sylux', exact: true });
    const routeHistory = () => page.evaluate(() => ({ url: location.href, length: history.length }));
    await expect(files).toHaveAttribute('inert', '');
    const before = await routeHistory();
    for (let i = 0; i < 20 && !await skip.evaluate(el => el === document.activeElement); i++) {
      await page.keyboard.press('Shift+Tab');
    }
    await expect(skip).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(skip).toBeFocused();
    expect(await routeHistory()).toEqual(before);

    if (action === 'move away' || action === 'leave and return') {
      await page.keyboard.press('Tab');
      await expect(home).toBeFocused();
    }
    if (action === 'leave and return') {
      await page.keyboard.press('Shift+Tab');
      await expect(skip).toBeFocused();
    }
    if (action === 'supersede') {
      const deferredFiles = await hold(page, '**/folders/projects/children?*');
      await page.evaluate(() => history.back());
      const filesRequest = await deferredFiles();
      await trashRequest.fallback();
      await expect(files).toHaveAttribute('inert', '');
      await expect(skip).toBeFocused();
      await filesRequest.fallback();
      await expect(files).not.toHaveAttribute('inert');
      await expect(page).toHaveURL(/#files\/projects$/);
      await expect(files.getByRole('heading', { name: 'Projects', level: 1, exact: true })).toBeFocused();
      return;
    }

    await trashRequest.fallback();
    const heading = page.getByRole('heading', { name: 'Trash', level: 1, exact: true });
    await expect(heading).toBeVisible();
    expect(await routeHistory()).toEqual(before);
    if (action === 'stay') {
      await expect(heading).toBeFocused();
      await expect(heading).toHaveCSS('outline-style', 'solid');
      await page.keyboard.press('Tab');
      await expect(page.getByRole('button', { name: 'Refresh trash', exact: true })).toBeFocused();
    } else {
      await expect(action === 'move away' ? home : skip).toBeFocused();
    }
  });
}
