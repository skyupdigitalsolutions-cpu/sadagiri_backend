import { tmpdir } from 'node:os';
import { join } from 'node:path';
// Runs before every test file, before src/config/env.ts is imported. Values set here win over .env
// (dotenv never overrides), so tests never touch the real database, Redis or SMS.
process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:1/test';
process.env.DIRECT_DATABASE_URL = '';
process.env.REDIS_URL = '';
process.env.SMS_PROVIDER = 'console';
process.env.JWT_ACCESS_SECRET = 'test-access-secret-test-access-secret-0123456789';
process.env.JWT_RESET_SECRET = 'test-reset-secret-test-reset-secret-0123456789ab';
process.env.HASH_SECRET = 'test-hash-secret-test-hash-secret-0123456789abcd';
process.env.GOV_ID_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
process.env.FILE_URL_SECRET = 'test-file-url-secret-test-file-url-secret-012345';
process.env.STORAGE_LOCAL_DIR = join(tmpdir(), 'fc-api-test-storage');
process.env.PUBLIC_BASE_URL = 'http://localhost:3000';
// Providers that would reach real services stay on their development implementations.
process.env.STORAGE_DRIVER = 'local';
process.env.PUSH_PROVIDER = 'console';
