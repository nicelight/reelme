import type Database from 'better-sqlite3';
import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import type { PhotoConfig } from './config.js';
export interface PhotoContext {
  app: FastifyInstance;
  db: Database.Database;
  config: PhotoConfig;
  now?: () => number;
  admin: preHandlerHookHandler;
  staff: preHandlerHookHandler;
  installation: preHandlerHookHandler;
}
export function httpError(statusCode: number, message: string) {
  return Object.assign(new Error(message), { statusCode });
}
