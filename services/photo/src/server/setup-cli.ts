import { setupPhoto } from './setup.js';
import { readPhotoConfig } from './config.js';
process.umask(0o077);
await setupPhoto(readPhotoConfig(), { adminPassword: process.env.PHOTO_ADMIN_PASSWORD, operatorPassword: process.env.PHOTO_OPERATOR_PASSWORD });
console.log('Photo настроен. Ключ фотоустановки находится в installation-key.txt внутри PHOTO_DATA_DIR.');
