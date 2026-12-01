import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';

async function replacementBackend(page: Page, outcome: 'confirmed' | 'lost-response' | 'uncertain' | 'changed' = 'confirmed') {
  const root = { id: 'root', parent_id: null, name: 'Files', kind: 'folder', etag: '"root:1"' };
  const original = { id: 'old', parent_id: 'root', name: 'same.bin', kind: 'file', size: 9, etag: '"old:1"' };
  let active: Array<Record<string, unknown>> = [original];
  let deleted: Array<Record<string, unknown>> = [];
  let issued = 0;
  let replacement = false;
  let uploadedName = original.name;
  let uploadedBytes = Buffer.alloc(0);
  let sent = 0;
  let committed = false;
  const bytes = Buffer.from('replacement bytes');
  await page.route('**/*', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (path === '/auth/csrf') return json({ csrf_token: 'csrf' });
    if (path === '/auth/local') return json({ account_id: 'owner', handle: 'owner', role: 'user' });
    if (path === '/folders/root/path') return json({ items: [root] });
    if (path === '/libraries') return json({ items: [root] });
    if (path === '/folders/root/children') return json({ items: active, has_more: false, next_cursor: null });
    if (path === '/trash') return json({ items: deleted.map((entry) => ({ ...entry, library_name: 'Files', original_path: [] })), next_cursor: null, has_more: false });
    if (path === '/mutation-tickets') {
      const body = request.postDataJSON();
      replacement = !!body.replacement;
      uploadedName = body.name; uploadedBytes = Buffer.alloc(0);
      if (replacement) expect(body.replacement).toEqual({ entry_id: 'old', etag: '"old:1"' });
      return json({ mutation_id: `upload-${++issued}`, ticket: `ticket-${issued}`, expires_at: 1893456000, max_chunk_length: 8 * 1024 * 1024 }, 201);
    }
    if (path === '/uploads') {
      if (!replacement && uploadedName === original.name) return json({ code: 'name_collision', message: 'Name conflict', request_id: 'test', existing: original }, 409);
      if (replacement) {
        expect(request.headers()['if-match']).toBe('"old:1"');
        expect(request.headers()['if-none-match']).toBeUndefined();
      }
      return json({ upload_id: `upload-${issued}` }, 201);
    }
    if (path.endsWith('/content') && request.method() === 'PATCH') {
      sent++;
      uploadedBytes = request.postDataBuffer()!;
      if (replacement) expect(uploadedBytes).toEqual(bytes);
      return json({ upload_id: `upload-${issued}`, mutation_id: `upload-${issued}`, status: 'staged', length: uploadedBytes.length, sha256: createHash('sha256').update(uploadedBytes).digest('hex'), published: false });
    }
    if (path.endsWith('/commit')) {
      if (outcome === 'changed' && replacement) return json({ code: 'replacement_changed' }, 412);
      if (replacement) expect(request.headers()['if-match']).toBe('"old:1"');
      if (!replacement) {
        active.push({ id: 'fresh', parent_id: 'root', name: uploadedName, kind: 'file', size: uploadedBytes.length, etag: '"fresh:1"' });
        committed = true;
        return json({ status: 'committed' }, 201);
      }
      if (outcome !== 'uncertain') {
        active = [{ ...original, id: 'new', size: bytes.length, etag: '"new:1"' }];
        deleted = [original];
        committed = true;
      }
      return outcome === 'confirmed' ? json({ status: 'committed' }, 201) : route.abort('failed');
    }
    if (/^\/uploads\/upload-\d+$/.test(path) && request.method() === 'DELETE') return route.fulfill({ status: 204 });
    if (/^\/uploads\/upload-\d+$/.test(path)) return json({ state: committed ? 'committed' : uploadedBytes.length ? 'publishing' : 'admitted', status: committed ? 'committed' : uploadedBytes.length ? 'staged' : 'admitted', bytes_received: uploadedBytes.length, writer_active: false });
    return route.continue();
  });
  await page.goto('/#files/root');
  await page.getByLabel('Account name').fill('owner');
  await page.getByLabel('Password').fill('a long test password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByText('same.bin', { exact: true })).toBeVisible();
  const choose = async () => {
    await page.getByLabel('Choose files to upload').setInputFiles({ name: 'same.bin', mimeType: 'application/octet-stream', buffer: bytes });
    await expect(page.getByRole('dialog')).toBeVisible();
  };
  return { choose, sent: () => sent };
}

const recoveryText = 'Replacement complete. The previous file is in trash. Rename the current file before restoring the previous one.';

async function assertFullRecoveryGuidance(page: Page, width: number, largeText = false) {
  const panel = page.getByRole('group', { name: 'Replacement guidance' });
  const status = panel.getByRole('status');
  await expect(status).toHaveText(recoveryText);
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(status).toBeInViewport({ ratio: 1 });
  await expect(page.locator('#file-action-status')).toBeEmpty();
  const fullTextIsVisible = await status.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(element);
    return element.clientHeight >= element.scrollHeight && element.clientWidth >= element.scrollWidth &&
      Array.from(range.getClientRects()).every(rect =>
        rect.top >= bounds.top && rect.bottom <= bounds.bottom && rect.left >= bounds.left && rect.right <= bounds.right);
  });
  expect(fullTextIsVisible).toBe(true);
  await panel.getByRole('button', { name: 'Dismiss replacement guidance' }).click({ trial: true });
  const evidence = process.env.SYLUX_ROUTINE_SCREENSHOTS;
  if (evidence) {
    const name = largeText ? `replacement-recovery-${width}-large-text` : `replacement-recovery-${width}`;
    await page.screenshot({ path: `${evidence}/${name}.png`, animations: 'disabled' });
  }
}

for (const width of [1280, 390]) {
  test(`replacement asks before sending bytes and explains recovery at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const backend = await replacementBackend(page);
    await backend.choose();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Replace same.bin?');
    await expect(dialog).toContainText('previous file will move to trash');
    expect(backend.sent()).toBe(0);
    await page.screenshot({ path: test.info().outputPath(`replacement-${width}.png`), fullPage: true, animations: 'disabled' });
    await page.getByRole('button', { name: 'Keep existing file' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Upload files', exact: true })).toBeFocused();
    expect(backend.sent()).toBe(0);
    await backend.choose();
    await page.getByRole('button', { name: 'Replace file', exact: true }).click();
    await assertFullRecoveryGuidance(page, width);
    expect(backend.sent()).toBe(1);
    if (width < 768) await page.locator('[data-slot=sidebar-trigger]').click();
    await page.getByRole('button', { name: 'Trash', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Restore same.bin' })).toBeVisible();
    await expect(page.getByRole('group', { name: 'Replacement guidance' })).toHaveCount(0);
  });
}

test('replacement recovery wraps at 320px with double-size text', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 900 });
  const backend = await replacementBackend(page);
  await backend.choose();
  await page.getByRole('button', { name: 'Replace file', exact: true }).click();
  const status = page.getByRole('group', { name: 'Replacement guidance' }).getByRole('status');
  await expect(status).toHaveText(recoveryText);
  await page.evaluate(() => document.documentElement.style.setProperty('--type-ui', '26px'));
  await expect(status).toHaveCSS('font-size', '26px');
  await assertFullRecoveryGuidance(page, 320, true);
  const dismiss = page.getByRole('button', { name: 'Dismiss replacement guidance' });
  await dismiss.focus();
  await page.keyboard.press('Enter');
  await expect(status).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Files', exact: true })).toBeFocused();
  expect(backend.sent()).toBe(1);
});

test('lost replacement response is resolved through upload status', async ({ page }) => {
  const backend = await replacementBackend(page, 'lost-response');
  await backend.choose();
  await page.getByRole('button', { name: 'Replace file', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Replacement complete.' })).toContainText('Replacement complete. The previous file is in trash.');
  await expect(page.getByText('Upload status needs checking')).toHaveCount(0);
});

test('uncertain replacement does not claim success or retry the upload', async ({ page }) => {
  const backend = await replacementBackend(page, 'uncertain');
  await backend.choose();
  await page.getByRole('button', { name: 'Replace file', exact: true }).click();
  await expect(page.getByText('Upload status needs checking')).toBeVisible();
  await expect(page.getByText('Replacement complete.', { exact: false })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Upload files', exact: true })).toBeDisabled();
  expect(backend.sent()).toBe(1);
});


test('changed replacement target explains failure and allows a fresh upload', async ({ page }) => {
  const backend = await replacementBackend(page, 'changed');
  await backend.choose();
  await page.getByRole('button', { name: 'Replace file', exact: true }).click();
  await expect(page.getByText('Replacement was not saved because the file or folder changed.', { exact: false })).toBeVisible();
  await expect(page.getByText('Upload status needs checking')).toHaveCount(0);
  await expect(page.getByLabel('Choose files to upload')).toBeEnabled();
  await page.getByLabel('Choose files to upload').setInputFiles({ name: 'fresh.bin', mimeType: 'application/octet-stream', buffer: Buffer.from('fresh bytes') });
  await expect(page.getByRole('row', { name: 'fresh.bin', exact: true })).toBeVisible();
  await expect(page.getByRole('row', { name: 'same.bin', exact: true })).toBeVisible();
  expect(backend.sent()).toBe(2);
});
