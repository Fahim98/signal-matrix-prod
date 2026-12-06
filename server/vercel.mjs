import { openDatabase } from './db.mjs';
import { createRequestListener } from './index.mjs';

/**
 * Wraps the HTTP request router for Vercel Serverless Functions while caching the
 * database connection/schema initialization across warm invocations.
 */
export function createVercelHandler({
  db: injectedDb = null,
  now = () => Date.now(),
  adminToken,
} = {}) {
  let dbPromise = injectedDb ? Promise.resolve(injectedDb) : null;

  async function getDb() {
    if (!dbPromise) {
      dbPromise = openDatabase().catch((err) => {
        dbPromise = null;
        throw err;
      });
    }
    return dbPromise;
  }

  return async function vercelHandler(req, res) {
    const db = await getDb();
    const listener = createRequestListener({ db, distDir: null, now, adminToken });
    await listener(req, res);
  };
}
