/** Real Photo routes and MIME over loopback SMTP. Prepublished images let us
 * exercise mail and screen visibility without calling a generation provider. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import sharp from 'sharp';
import { smtpFixture, mailText } from '../../../tests/email-smtp.js';
import { createPhotoApp } from '../src/server/app.js';
import { openPhotoDatabase } from '../src/server/db.js';
import { setupPhoto } from '../src/server/setup.js';
import { photoDate } from '../src/server/sessions/store.js';

async function prepared(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(),'photo-smtp-'));
  const config = {dataDir:dir, origin:'https://photo.test', port:3100, host:'127.0.0.1'};
  const password = randomUUID(), id = randomUUID(), slot = randomUUID();
  const receive = randomBytes(32).toString('base64url'), download = randomBytes(32).toString('base64url');
  const statusPath = '/photo/api/receive/' + receive;
  const downloadPath = '/photo/download/' + download;
  const date = photoDate();
  let time = Date.parse(date + 'T12:00:00+07:00');
  let providerCalls = 0;
  await setupPhoto(config,{adminPassword:password,operatorPassword:password});
  const bytes = await sharp({create:{width:24,height:32,channels:3,background:'tomato'}}).png().toBuffer();
  const path = join('media','results',id,'result');
  await mkdir(join(dir,'media','results',id),{recursive:true});
  await writeFile(join(dir,path),bytes);
  const db = openPhotoDatabase(dir);
  db.prepare('INSERT INTO events(key,date,event_no,name) VALUES(?,?,1,?)').run(date,date,'SMTP');
  db.prepare("INSERT INTO slots(id,config) VALUES(?, '{}')").run(slot);
  db.prepare(`INSERT INTO sessions(id,start_request_id,event_key,date,number,slot_id,kind,snapshot,state,created_at,
    ready_at,result_path,result_mime,result_size,width,height)
    VALUES(?,?,?,?,7,?,'guest','{}','ready',?,?,?,?,?,24,32)`).run(id,randomUUID(),date,date,slot,time,time,path,'image/png',bytes.byteLength);
  db.prepare('INSERT INTO session_delivery(session_id,receive_token,download_token) VALUES(?,?,?)').run(id,receive,download);
  const smtp = await smtpFixture();
  const start = async () => {
    const app = await createPhotoApp(config, {now:() => time, email:{from:'sender@photo.test',transport:smtp.transport},
      worker:{intervalMs:20,providerFor:() => {providerCalls++; throw Error('unexpected generation');}}});
    await app.ready();
    return app;
  };
  let app = await start();
  t.after(async () => { await app.close(); await smtp.close(); db.close(); await rm(dir,{recursive:true,force:true}); });
  const login = await app.inject({method:'POST', url:'/photo/api/auth/login', headers:{origin:config.origin},
    payload:{username:'operator',password}});
  assert.equal(login.statusCode,200);
  const staff = {cookie:login.cookies[0].name + '=' + login.cookies[0].value};
  const send = (email = 'visitor@photo.test') => app.inject({method:'POST',url:statusPath + '/email',headers:{origin:config.origin},payload:{email}});
  const status = async () => {
    const reply = await app.inject(statusPath);
    assert.equal(reply.statusCode,200);
    return reply.json() as { emailState:string; emailConfirmedAt:number|null; canSubmit:boolean };
  };
  async function until(state: string) {
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      const current = await status();
      if (current.emailState === state) return current;
      await wait(15);
    }
    assert.fail('Expected ' + state + ', actual ' + JSON.stringify(await status()));
  }
  async function projection() {
    const reply = await app.inject({url:'/photo/api/display/today',headers:staff});
    assert.equal(reply.statusCode,200);
    return reply.json() as { hiddenIds:string[]; sessions: {id:string; hideAt:number|null}[] };
  }
  async function assertDownload() {
    const reply = await app.inject(downloadPath);
    assert.equal(reply.statusCode,200);
    assert.equal(reply.headers['content-type'],'image/png');
    assert.deepEqual(reply.rawPayload,bytes);
    assert.equal(providerCalls,0);
  }
  return {config,id,smtp,db,bytes,send,status,until,projection,assertDownload,downloadPath, now:()=>time,
    advance:(n:number) => { time += n; },
    async restart(recover?: () => void) { await app.close(); recover?.(); app = await start(); },
  };
}

function pngAttachment(raw: string) {
  const match = raw.match(/Content-Type: image\/png[^]*?Content-Transfer-Encoding: base64[^]*?\r\n\r\n([^]*?)\r\n--/i);
  assert.ok(match,'PNG attachment in MIME envelope');
  assert.match(raw,/Content-Disposition: attachment; filename="?reelme-7\.png/i);
  return Buffer.from(match[1].replace(/\s/g,''),'base64');
}

test('SMTP receives the saved Photo PNG once and starts the three-minute screen timer on acceptance', async t => {
  const f = await prepared(t);
  let accept!: () => void;
  const decision = new Promise<void>(resolve => { accept = resolve; });
  f.smtp.setAction(async () => { await decision; return '250 2.0.0 Accepted'; });
  try {
    const queued = await f.send();
    assert.equal(queued.statusCode,200);
    assert.equal(queued.json().emailState,'pending');
    assert.equal((await f.send()).statusCode,409);
    await f.until('sending');
    assert.equal((await f.status()).emailConfirmedAt,null);
    assert.equal((await f.projection()).sessions[0].hideAt,null);
    f.advance(4000);
  } finally { accept(); }
  const sent = await f.until('sent');
  assert.equal(sent.canSubmit,false);
  const acceptedAt = f.now();
  assert.equal(sent.emailConfirmedAt,acceptedAt);
  assert.equal(f.smtp.messages.length,1);
  assert.equal(f.smtp.messages[0].recipient,'visitor@photo.test');
  assert.deepEqual(pngAttachment(f.smtp.messages[0].raw),f.bytes);
  assert.equal((await f.send('another@photo.test')).statusCode,409);
  f.advance(179999);
  assert.equal((await f.projection()).sessions[0].hideAt,acceptedAt+180000);
  f.advance(1);
  const expired = await f.projection();
  assert.equal(expired.sessions.length,0);
  assert.deepEqual(expired.hiddenIds,[]);
  await f.restart();
  assert.equal((await f.status()).emailConfirmedAt,acceptedAt);
  assert.equal((await f.send()).statusCode,409);
  await f.assertDownload();
  assert.equal(f.smtp.messages.length,1);
});

test('an explicit SMTP attachment-size refusal sends the personal Photo link once', async t => {
  const f = await prepared(t);
  f.smtp.setAction(async m => /Content-Type: image\/png/i.test(m.raw) ? '552 5.3.4 Message too large' : '250 Accepted');
  assert.equal((await f.send()).statusCode,200);
  await f.until('sent');
  assert.equal(f.smtp.messages.length,2);
  assert.deepEqual(pngAttachment(f.smtp.messages[0].raw),f.bytes);
  assert.doesNotMatch(f.smtp.messages[1].raw,/Content-Disposition: attachment/i);
  const link = /https?:\/\/[^\s<>]+/.exec(mailText(f.smtp.messages[1].raw))?.[0];
  assert.equal(link,f.config.origin + f.downloadPath);
  await f.assertDownload();
});

test('missing SMTP acknowledgement leaves the file available and accepts an explicit retry', async t => {
  const f = await prepared(t);
  f.smtp.setAction(async () => null);
  assert.equal((await f.send()).statusCode,200);
  const failed = await f.until('failed');
  assert.equal(failed.canSubmit,true);
  assert.equal(failed.emailConfirmedAt,null);
  assert.equal(f.smtp.messages.length,1);
  await f.assertDownload();
  f.smtp.setAction(async () => '250 Accepted');
  assert.equal((await f.send('retry@photo.test')).statusCode,200);
  await f.until('sent');
  assert.equal(f.smtp.messages.length,2);
  assert.equal(f.smtp.messages[1].recipient,'retry@photo.test');
  assert.deepEqual(pngAttachment(f.smtp.messages[1].raw),f.bytes);
  await f.assertDownload();
});

test('restart leaves an interrupted sending job for explicit retry', async t => {
  const f = await prepared(t);
  await f.restart(() => {
    f.db.prepare("UPDATE session_delivery SET email_state='sending',email=?,email_requested_at=? WHERE session_id=?")
      .run('first@photo.test',f.now(),f.id);
  });
  const failed = await f.until('failed');
  assert.equal(failed.emailConfirmedAt,null);
  assert.equal(failed.canSubmit,true);
  assert.equal(f.smtp.messages.length,0);
  await f.assertDownload();
  assert.equal((await f.send()).statusCode,200);
  await f.until('sent');
  assert.equal(f.smtp.messages.length,1);
  await f.assertDownload();
});

test('restart delivers an already queued photo once', async t => {
  const f = await prepared(t);
  await f.restart(() => {
    f.db.prepare("UPDATE session_delivery SET email_state='pending',email=?,email_requested_at=? WHERE session_id=?")
      .run('queued@photo.test',f.now(),f.id);
  });
  await f.until('sent');
  await f.restart();
  assert.equal((await f.status()).emailState,'sent');
  assert.equal(f.smtp.messages.length,1);
  assert.equal(f.smtp.messages[0].recipient,'queued@photo.test');
  assert.deepEqual(pngAttachment(f.smtp.messages[0].raw),f.bytes);
  await f.assertDownload();
});
