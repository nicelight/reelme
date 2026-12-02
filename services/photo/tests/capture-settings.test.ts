import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPhotoApp } from '../src/server/app.js';
import { openPhotoDatabase } from '../src/server/db.js';
import { setupPhoto } from '../src/server/setup.js';

test('Photo admin capture settings validate complete updates and take precedence over the environment after restart', async () => {
  const dataDir = await mkdtemp(join(tmpdir(),'photo-capture-settings-'));
  const envSettings = {photoMaxEdge:1024 as const,rotateWebUsb180:true,startMode:'automatic' as const,countdownSeconds:17};
  const config = {dataDir,origin:'http://localhost:3100',port:3100,host:'127.0.0.1',captureSettings:envSettings};
  const credentials = {adminPassword:randomUUID(),operatorPassword:randomUUID()};
  await setupPhoto(config,credentials);
  // Simulate an installation created before this settings table existed.
  const legacy = openPhotoDatabase(dataDir);
  legacy.exec('DROP TABLE capture_settings');
  legacy.close();
  const offline = {worker:{autoStart:false}};
  let app = await createPhotoApp(config,offline);
  try {
    async function login(username: 'admin'|'operator', password: string) {
      const response = await app.inject({method:'POST',url:'/photo/api/auth/login',
        headers:{origin:config.origin},payload:{username,password}});
      assert.equal(response.statusCode,200);
      return {origin:config.origin,cookie:response.cookies[0].name+'='+response.cookies[0].value};
    }
    const url = '/photo/api/admin/capture-settings';
    const admin = await login('admin',credentials.adminPassword);
    const operator = await login('operator',credentials.operatorPassword);
    const install = {authorization:'Bearer '+(await readFile(join(dataDir,'installation-key.txt'),'utf8')).trim()};
    const get = (headers: Record<string,string>) => app.inject({url,headers});
    const put = (payload: object, headers: Record<string,string> = admin) => app.inject({method:'PUT',url,headers,payload});
    const initial = {...envSettings,receiptSeconds:5};
    const saved = {photoMaxEdge:2048,rotateWebUsb180:false,startMode:'manual',countdownSeconds:1,receiptSeconds:60};
    assert.deepEqual((await get(admin)).json(),initial);
    for (const [headers,status] of [[{},401],[install,401],[operator,403]] as const) {
      assert.equal((await get(headers)).statusCode,status);
      assert.equal((await put(saved,headers)).statusCode,status);
    }
    assert.equal((await put(saved,{cookie:admin.cookie})).statusCode,403);
    assert.equal((await put(saved,{...admin,origin:'https://other.example'})).statusCode,403);
    for (const invalid of [{},envSettings,{...saved,photoMaxEdge:800},{...saved,rotateWebUsb180:1},
      {...saved,startMode:'auto'},{...saved,countdownSeconds:1.5},{...saved,countdownSeconds:61},
      {...saved,receiptSeconds:0},{...saved,receiptSeconds:'5'},{...saved,reviewSeconds:3}]) {
      assert.equal((await put(invalid)).statusCode,400);
    }
    assert.deepEqual((await get(admin)).json(),initial);
    const result = await put(saved);
    assert.equal(result.statusCode,200,result.body);
    assert.deepEqual(result.json(),saved);
    await app.close();
    await setupPhoto(config,credentials);
    app = await createPhotoApp({...config,captureSettings:{...envSettings,photoMaxEdge:0}},offline);
    assert.deepEqual((await get(admin)).json(),saved);
  } finally {
    await app.close();
    await rm(dataDir,{recursive:true,force:true});
  }
});
