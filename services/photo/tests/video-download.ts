/** Keep a live Video download with the same event date and number as a Photo
 * guest. Its app, SQLite and MP4 remain in the disposable Video fixture. */
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { fixture, videoBytes } from '../../../tests/helpers.js';
import { preparedSession } from '../../../tests/receive-fixture.js';
import { openDatabase } from '../../../src/server/db.js';
import { publishReady } from '../../../src/server/sessions/receive.js';

export async function videoDownload(t: TestContext, date: string, number: number) {
  const video = await fixture();
  t.after(() => video.close());
  const now = Date.parse(date + 'T12:00:00+07:00');
  video.advance(now - Date.UTC(2026, 0, 1));
  const mp4 = await videoBytes(video.root, 1);
  const session = await preparedSession(video.config.dataDir, mp4, number, date);
  const db = openDatabase(video.config.dataDir);
  let token: string;
  try {
    await publishReady(db, video.config.dataDir, session.id, video.config.origin, () => now);
    const row = db.prepare<[string], {download_token:string}>('SELECT download_token FROM session_delivery WHERE session_id=?').get(session.id);
    assert.ok(row);
    token = row.download_token;
  } finally { db.close(); }
  async function check() {
    const response = await video.app.inject('/download/' + token);
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['content-type'], 'video/mp4');
    assert.deepEqual(response.rawPayload, mp4);
  }
  await check();
  return check;
}
