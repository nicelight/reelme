/** Exercise real Photo session creation, multipart uploads, and finalize in guest browser tests. */
import { expect, type APIRequestContext } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import jsQR from 'jsqr';
import sharp from 'sharp';

export async function decodeQr(png: Buffer) {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const decoded = jsQR(new Uint8ClampedArray(data), info.width, info.height);
  if (!decoded) throw new Error('Не удалось прочитать QR');
  return decoded.data;
}

export async function captureGuests(staff: APIRequestContext, {origin, adminPassword}: {origin: string; adminPassword: string}, dataDir: string, originals: Buffer[]) {
  const headers = {origin};
  expect((await staff.post(origin + '/photo/api/auth/login', {
    headers, data: { username: 'admin', password: adminPassword },
  })).ok()).toBe(true);
  const cover = await staff.post(origin + '/photo/api/admin/slot-media', {
    headers, multipart: { file: { name: 'cover.jpg', mimeType: 'image/jpeg', buffer: originals[0] } },
  });
  expect(cover.status()).toBe(201);
  const slot = await staff.post(origin + '/photo/api/admin/slots', { headers, data: {
    description: 'Два портрета', mode: 'PHOTO', visible: true, model: 'meta/muse-image/edit',
    operation: 'image_edit', prompt: 'Цветной портрет', parameters: { aspect_ratio: 'auto' },
    coverId: (await cover.json()).id, referenceId: null, testPhotoId: null,
  } });
  expect(slot.status()).toBe(201);
  const slotId = (await slot.json()).id;
  const capture = origin + '/photo/api/capture/sessions';
  const install = { Authorization: 'Bearer ' + (await readFile(join(dataDir, 'installation-key.txt'), 'utf8')).trim() };
  const ids: string[] = [];
  for (const buffer of originals) {
    const created = await staff.post(capture, { headers: install, data: {
      startRequestId: randomUUID(), slotId, eventSetup: { action: 'skip' },
    } });
    expect(created.status()).toBe(201);
    const session = await created.json();
    expect(session.number).toBe(ids.length + 1);
    ids.push(session.sessionId);
    const base = capture + '/' + session.sessionId;
    const frame = await staff.put(base + '/photos/0', {
      headers: install, multipart: { file: { name: 'frame.jpg', mimeType: 'image/jpeg', buffer } },
    });
    expect(frame.ok()).toBe(true);
    expect((await staff.post(base + '/finalize', { headers: install })).ok()).toBe(true);
  }
  return ids;
}
