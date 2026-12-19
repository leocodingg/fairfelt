// Persistence. Everything the app remembers is one JSON document:
// users + lifetime stats, tables (seats, stacks, ledgers), finished sessions, deck audit.
//
//   default           ./data/fairfelt.json   (set DATA_DIR to move it)
//   DATABASE_URL set  one JSONB row in Postgres, for hosts whose disk is wiped on restart
//
// A friends' game writes a few kilobytes a few times a minute, so "whole document,
// debounced" is simpler and safer than a schema, and trivially portable.

import fs from 'node:fs';
import path from 'node:path';

const empty = () => ({
  version: 1,
  secret: null,
  users: {},
  google: {},
  names: {}, // lower-cased username -> user id
  admin: null, // user id of the account that may reset passwords (the first one created)
  tables: {},
  sessions: [],
  h2h: {}, // 'uidA|uidB' (sorted) -> record from uidA's side; shown only to those two players
  audit: { cards: new Array(52).fill(0), nlh: 0, pairs: 0, suited: 0, aces: 0 },
});

function fileBackend(dir) {
  const file = path.join(dir, 'fairfelt.json');
  return {
    kind: `file ${file}`,
    async load() {
      let text;
      try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
      try { return JSON.parse(text); } catch {
        const aside = `${file}.unreadable-${Date.now()}`;
        fs.renameSync(file, aside);
        console.error(`[store] ${file} was not valid JSON. Moved it to ${aside} and started fresh.`);
        return null;
      }
    },
    async save(json) {
      await fs.promises.mkdir(dir, { recursive: true });
      const tmp = `${file}.tmp`;
      await fs.promises.writeFile(tmp, json);
      await fs.promises.rename(tmp, file); // atomic: a crash never leaves half a file
    },
  };
}

async function postgresBackend(url, PoolClass) {
  const Pool = PoolClass || (await import('pg')).default.Pool;
  const pool = new Pool({ connectionString: url, max: 2, idleTimeoutMillis: 20000 });
  pool.on?.('error', (e) => console.error('[store] postgres connection:', e.message));
  await pool.query('CREATE TABLE IF NOT EXISTS fairfelt_state (id integer PRIMARY KEY, data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())');
  return {
    kind: 'postgres',
    async load() {
      const r = await pool.query('SELECT data FROM fairfelt_state WHERE id = 1');
      const d = r.rows[0]?.data;
      return typeof d === 'string' ? JSON.parse(d) : d || null;
    },
    async save(json) {
      await pool.query(
        'INSERT INTO fairfelt_state (id, data) VALUES (1, $1::jsonb) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()',
        [json],
      );
    },
    close: () => pool.end(),
  };
}

export async function openStore(env = process.env, opts = {}) {
  const backend = env.DATABASE_URL
    ? await postgresBackend(env.DATABASE_URL, opts.Pool)
    : fileBackend(env.DATA_DIR || path.resolve('data'));
  const data = Object.assign(empty(), (await backend.load()) || {});
  if (!Array.isArray(data.audit?.cards) || data.audit.cards.length !== 52) data.audit = empty().audit;

  let timer = null;
  let chain = Promise.resolve();
  const write = async () => {
    try { await backend.save(JSON.stringify(data)); } catch (e) {
      console.error('[store] save failed, will retry:', e.message);
      schedule(3000);
    }
  };
  function schedule(ms = 400) {
    if (timer) return;
    timer = setTimeout(() => { timer = null; chain = chain.then(write); }, ms);
    timer.unref?.();
  }
  return {
    data,
    kind: backend.kind,
    save: () => schedule(),
    flush() { if (timer) { clearTimeout(timer); timer = null; } chain = chain.then(write); return chain; },
    close: async () => { await backend.close?.(); },
  };
}
