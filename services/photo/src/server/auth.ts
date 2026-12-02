// Staff sessions and installation Bearer keys are distinct credentials in the Photo database.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { secret, digest, passwordHash, passwordMatches } from './credentials.js';
import { httpError } from './context.js';
import type { PhotoConfig } from './config.js';

export async function registerAuth(app: FastifyInstance, db: Database.Database, config: PhotoConfig) {
  const secure = config.origin.startsWith('https:');
  const cookie = secure ? '__Secure-reelme-photo' : 'reelme-photo';
  const options = { path: '/photo', httpOnly: true, secure, sameSite:'strict' as const };
  const dummy = await passwordHash(secret());
  const days = (d:number) => d * 86400;
  function checkOrigin(req: FastifyRequest) {
    if (req.headers.origin !== config.origin) throw httpError(403, 'Недопустимый Origin');
  }
  function session(req: FastifyRequest) {
    const id = req.cookies[cookie];
    if (!id || req.headers.authorization) return undefined;
    return db.prepare('SELECT role FROM auth_sessions WHERE digest=? AND (expires_at IS NULL OR expires_at>?)').get(digest(id), Date.now()) as {role:'admin'|'operator'} | undefined;
  }
  function staffRole(req: FastifyRequest) {
    const account = session(req);
    if (!account) throw httpError(401, 'Войдите в Photo');
    if (!['GET','HEAD'].includes(req.method)) checkOrigin(req);
    return account.role;
  }
  app.post('/api/auth/login',{config:{rateLimit:{max:10,timeWindow:'1 minute'}}},async (req,reply) => {
    checkOrigin(req);
    const {username,password} = z.object({username:z.string().max(80),password:z.string().max(256)}).parse(req.body);
    const account = db.prepare('SELECT password_hash FROM accounts WHERE role=?').get(username) as {password_hash:string} | undefined;
    const valid = await passwordMatches(password, account?.password_hash ?? dummy);
    if (!valid || !account) throw httpError(401,'Неверный логин или пароль');
    const id = secret();
    db.transaction(() => {
      if (req.cookies[cookie]) db.prepare('DELETE FROM auth_sessions WHERE digest=?').run(digest(req.cookies[cookie]!));
      db.prepare('INSERT INTO auth_sessions VALUES(?,?,?)').run(digest(id),username,username==='admin'?Date.now()+days(30)*1000:null);
    })();
    reply.setCookie(cookie,id,{...options,maxAge:days(username==='admin'?30:400)});
    return {role:username};
  });
  app.get('/api/auth/session',async req=>({role:session(req)?.role ?? null}));
  app.post('/api/auth/logout',async (req,reply)=>{
    checkOrigin(req);
    if (req.cookies[cookie]) db.prepare('DELETE FROM auth_sessions WHERE digest=?').run(digest(req.cookies[cookie]!));
    reply.clearCookie(cookie,options);
    return {ok:true};
  });
  return {
    admin: async (req:FastifyRequest)=>{ if(staffRole(req)!=='admin') throw httpError(403,'Требуются права администратора'); },
    staff: async (req:FastifyRequest)=>{ staffRole(req); },
    installation: async (req:FastifyRequest)=>{
      const key = /^Bearer ([\w-]{43})$/.exec(req.headers.authorization || '')?.[1];
      if(!key || !db.prepare('SELECT 1 FROM installation_keys WHERE digest=?').get(digest(key))) throw httpError(401,'Требуется ключ фотоустановки');
    }
  };
}
