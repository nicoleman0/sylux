import { expect, test } from '@playwright/test';

test('a tall image can be scrolled at fit width and on both axes after zooming', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 720 });
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 960;
    canvas.height = 3000;
    return canvas.toDataURL().split(',')[1];
  });
  const bytes = Buffer.from(png, 'base64');
  const root = { id: 'root', parent_id: null, name: 'Files', kind: 'folder', etag: '"root:1"' };
  const image = { id: 'image', parent_id: root.id, name: 'tall.png', kind: 'file', size: bytes.byteLength, etag: '"1"' };
  await page.route('**/*', async route => {
    switch (new URL(route.request().url()).pathname) {
      case '/auth/csrf': return route.fulfill({ json: { csrf_token: 'csrf' } });
      case '/auth/local': return route.fulfill({ json: { account_id: 'owner', handle: 'owner', role: 'user', csrf_token: 'csrf' } });
      case '/libraries': return route.fulfill({ json: { items: [root] } });
      case '/folders/root/path': return route.fulfill({ json: { items: [root] } });
      case '/folders/root/children': return route.fulfill({ json: { items: [image], next_cursor: null, has_more: false } });
      case '/entries/image/content': return route.fulfill({ contentType: 'image/png', body: Buffer.from(bytes) });
      default: return route.continue();
    }
  });

  await page.goto('/#files/root');
  await page.getByLabel('Account name').fill('owner');
  await page.getByLabel('Password', { exact: true }).fill('password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  const file = page.getByRole('button', { name: 'Preview tall.png', exact: true });
  await file.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Preview tall.png' });
  const canvas = dialog.getByRole('region', { name: 'Image canvas' });
  const geometry = () => canvas.evaluate(el => ({
    x: el.scrollLeft, y: el.scrollTop,
    maxX: el.scrollWidth - el.clientWidth, maxY: el.scrollHeight - el.clientHeight,
  }));
  await expect(dialog.getByRole('button', { name: 'Whole image' })).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.getByRole('button', { name: 'Fit width' })).toBeEnabled();
  await expect.poll(geometry).toMatchObject({ maxX: 0, maxY: 0 });

  await dialog.getByRole('button', { name: 'Fit width' }).click();
  const fitWidth = await geometry();
  expect(fitWidth.maxX).toBe(0);
  expect(fitWidth.maxY).toBeGreaterThan(0);
  await dialog.getByRole('button', { name: 'Zoom in' }).press('Tab');
  await expect(canvas).toBeFocused();
  await page.keyboard.press('End');
  await expect.poll(geometry).toMatchObject({ y: fitWidth.maxY });

  await dialog.getByRole('button', { name: 'Zoom in' }).press('Enter');
  const zoomed = await geometry();
  expect(zoomed.maxX).toBeGreaterThan(0);
  expect(zoomed.maxY).toBeGreaterThan(fitWidth.maxY);
  await canvas.press('Home');
  await expect.poll(geometry).toMatchObject({ y: 0 });
  await canvas.hover();
  await page.mouse.wheel(-10000, 0);
  await expect.poll(geometry).toMatchObject({ x: 0 });
  await page.mouse.wheel(0, 10000);
  await expect.poll(geometry).toMatchObject({ y: zoomed.maxY });
  await page.mouse.wheel(10000, 0);
  await expect.poll(() => canvas.evaluate(el => {
    const edge = el.querySelector('img')!.getBoundingClientRect().right;
    return Math.round(edge - el.getBoundingClientRect().right);
  })).toBeLessThanOrEqual(0);

  await expect(dialog.getByRole('button', { name: 'Download file' })).toBeInViewport();
  await expect(dialog.getByRole('button', { name: 'Close preview' })).toBeInViewport();
  await page.keyboard.press('Escape');
  await expect(file).toBeFocused();
});


test('whole image keeps small images at intrinsic size while fit width and zoom can enlarge them', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  const png = await page.evaluate(() => { const canvas = document.createElement('canvas'); canvas.width = 48; canvas.height = 32; return canvas.toDataURL().split(',')[1]; });
  const bytes = Buffer.from(png, 'base64');
  const root = { id: 'root', parent_id: null, name: 'Files', kind: 'folder', etag: '"root:1"' };
  const image = { id: 'image', parent_id: root.id, name: 'small.png', kind: 'file', size: bytes.byteLength, etag: '"1"' };
  await page.route('**/*', async route => {
    switch (new URL(route.request().url()).pathname) {
      case '/auth/csrf': return route.fulfill({ json: { csrf_token: 'csrf' } });
      case '/auth/local': return route.fulfill({ json: { account_id: 'owner', handle: 'owner', role: 'user', csrf_token: 'csrf' } });
      case '/libraries': return route.fulfill({ json: { items: [root] } });
      case '/folders/root/path': return route.fulfill({ json: { items: [root] } });
      case '/folders/root/children': return route.fulfill({ json: { items: [image], next_cursor: null, has_more: false } });
      case '/entries/image/content': return route.fulfill({ contentType: 'image/png', body: Buffer.from(bytes) });
      default: return route.continue();
    }
  });
  await page.goto('/#files/root');
  await page.getByLabel('Account name').fill('owner');
  await page.getByLabel('Password', { exact: true }).fill('password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Preview small.png', exact: true }).press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Preview small.png' });
  const img = dialog.locator('img');
  await expect(img).toHaveJSProperty('naturalWidth', 48);
  await expect(img).toHaveJSProperty('naturalHeight', 32);
  await expect.poll(() => img.evaluate(el => [el.clientWidth, el.clientHeight])).toEqual([48, 32]);
  await dialog.getByRole('button', { name: 'Fit width' }).click();
  await expect.poll(() => img.evaluate(el => el.clientWidth)).toBeGreaterThan(48);
  await dialog.getByRole('button', { name: '100% (actual size)' }).click();
  await expect.poll(() => img.evaluate(el => el.clientWidth)).toBe(48);
  await dialog.getByRole('button', { name: 'Zoom in' }).click();
  await expect.poll(() => img.evaluate(el => el.clientWidth)).toBeGreaterThan(48);
});
