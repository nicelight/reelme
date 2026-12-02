import { createPhotoApp } from './app.js';
import { readPhotoConfig } from './config.js';
process.umask(0o077);
const config = readPhotoConfig();
const app = await createPhotoApp(config);
for (const sig of ['SIGINT','SIGTERM'] as const) process.once(sig,()=>void app.close());
await app.listen({port:config.port,host:config.host});
console.log('Photo слушает ' + config.host + ':' + config.port);
