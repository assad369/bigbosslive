import { MongoClient } from 'mongodb';

/**
 * Moves stored media URLs off the uncached r2.dev hosts onto the buckets'
 * Cloudflare custom domains, where reads are served from Cloudflare's cache
 * instead of billing an R2 Class B operation each.
 *
 *   node dist/cli/scripts/rewrite-media-urls.js            # dry run: what would change, per collection
 *   node dist/cli/scripts/rewrite-media-urls.js --apply    # write it
 *   add --current to leave history collections (sessions, chats, logs, bets...) alone
 *
 * Every string field equal to a mapped base, or starting with `<base>/`, is
 * rewritten (the stored storage public URL included, unless it is encrypted).
 * One update per document, conditional on its old values; idempotent;
 * collections named *audit* / *ledger* are never touched. Hosts that are not
 * mapped are only reported.
 */
export const MEDIA_HOSTS: Readonly<Record<string, string>> = {
  'https://pub-8a54c2ecc16f44b2b95cb092dc4b4dc9.r2.dev': 'https://doyel-media.asadsoft.cloud',
  'https://pub-472799143e5d45ca9f6255dc7922ae93.r2.dev': 'https://phm-media.asadsoft.cloud',
  'https://pub-1ccfeec2d296437fbf15d6cddf63f812.r2.dev': 'https://newflow-media.asadsoft.cloud',
  'https://pub-892e7ecdac5e4adfb35d99ce50a0f002.r2.dev': 'https://cutelive-media.asadsoft.cloud',
  'https://pub-48d94f1ea2de4a06b466f6cfe9ac34ee.r2.dev': 'https://bdlive-media.asadsoft.cloud',
  'https://pub-a3a7bd871ad34b94a112a6d400f04043.r2.dev': 'https://alo-media.asadsoft.cloud',
  'https://pub-569faccea31840c899c968b525d6ede2.r2.dev': 'https://panda-media.asadsoft.cloud',
  'https://pub-2dd1260319ed4fbf97cd243f792b4bb5.r2.dev': 'https://aclive-media.asadsoft.cloud',
  'https://pub-58c3ddfeb3ba402ba4f4245cc1bb4bda.r2.dev': 'https://nishi-media.asadsoft.cloud',
  'https://pub-8cbf752cb1b54d43b60a90d5a3d43789.r2.dev': 'https://maya-media.asadsoft.cloud',
  'https://pub-4897f5fa9d1640f79814c2b451b428dd.r2.dev': 'https://bigboss-media.asadsoft.cloud',
  'https://pub-4449ffab22d74dcab7cc867ff46615d2.r2.dev': 'https://media.asadsoft.cloud',
  'https://pub-96903321e76544ea8de2d62a7a1108eb.r2.dev': 'https://hello-media.asadsoft.cloud',
  'https://pub-0e826cbd832141aea12461ec4056c795.r2.dev': 'https://proba-media.asadsoft.cloud',
  'https://pub-cb50e77ae3eb47318caba67b669030d3.r2.dev': 'https://profilephoto-media.asadsoft.cloud',
  'https://pub-95d0c4ecbf0e4f84a01a186efbd911e2.r2.dev': 'https://animatedframe-media.asadsoft.cloud',
};
const SKIP = /audit|ledger/i;
/** With --current, history is left alone: only what apps show now (users, catalogs, settings, rooms, posts) moves. */
const HISTORY = /log|session|duration|bet|batch|round|chat|message|link|participation|history|notification|transaction|txn|event|snapshot|record|report|contribution|earning|withdraw|purchase|sale|payment|order|receipt|ledger|audit/i;
const PAUSE_EVERY = 200;
const PAUSE_MS = 50;
const HOST_RX = /https:\/\/pub-[0-9a-f]{32}\.r2\.dev/g;

/** The rewritten string, or null when [s] is not under a mapped base. Pure. */
export function mapUrl(s: string): string | null {
  for (const [from, to] of Object.entries(MEDIA_HOSTS)) {
    if (s === from || s.startsWith(`${from}/`)) return to + s.slice(from.length);
  }
  return null;
}

/** Every string under [v] that mentions r2.dev, with its dotted path. Ids and dates are skipped. Pure. */
export function r2Strings(v: unknown, path = '', out: Array<[string, string]> = []): Array<[string, string]> {
  if (typeof v === 'string') {
    if (v.includes('.r2.dev')) out.push([path, v]);
  } else if (Array.isArray(v)) {
    v.forEach((x, i) => r2Strings(x, path ? `${path}.${i}` : String(i), out));
  } else if (v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (!path && k === '_id') continue;
      r2Strings(x, path ? `${path}.${k}` : k, out);
    }
  }
  return out;
}

interface Stat {
  col: string;
  docs: number;
  urls: number;
  applied: number;
  unmapped: number;
  hosts: Record<string, number>;
  fields: Record<string, number>;
  skipped?: boolean;
}

/** Storage settings are re-read within 30 s (StorageSettingsService), so nothing to signal. */
async function onStorageChanged(): Promise<void> {}

async function run(apply: boolean, current: boolean): Promise<void> {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI is required');
  const client = new MongoClient(uri, { maxPoolSize: 3, appName: 'rewrite-media-urls' });
  await client.connect();
  try {
    const db = client.db(process.env.MONGODB_DB ?? 'bigbosslive');
    console.log(JSON.stringify({ db: db.databaseName, apply, current }));
    const names = (await db.listCollections({}, { nameOnly: true }).toArray())
      .map((c) => c.name)
      .filter((n) => !n.startsWith('system.'))
      .sort();
    const total = { docs: 0, urls: 0, applied: 0, unmapped: 0 };
    let writes = 0;
    let storageChanged = false;
    for (const name of names) {
      if (current && HISTORY.test(name)) continue;
      const c = db.collection(name);
      const stat: Stat = { col: name, docs: 0, urls: 0, applied: 0, unmapped: 0, hosts: {}, fields: {} };
      const writable = !SKIP.test(name);
      for await (const doc of c.find({})) {
        if (!JSON.stringify(doc).includes('.r2.dev')) continue;
        const filter: Record<string, unknown> = { _id: doc._id };
        const set: Record<string, string> = {};
        for (const [p, v] of r2Strings(doc)) {
          // Earlier bases stay accepted as our own media: keep them, and add the new one below.
          if (p === 'knownPublicBases' || p.startsWith('knownPublicBases.')) continue;
          for (const h of new Set(v.match(HOST_RX) ?? [])) stat.hosts[h] = (stat.hosts[h] ?? 0) + 1;
          const field = p.replace(/\.\d+(?=\.|$)/g, '.N');
          stat.fields[field] = (stat.fields[field] ?? 0) + 1;
          const to = mapUrl(v);
          if (to === null) {
            stat.unmapped++;
            continue;
          }
          filter[p] = v;
          set[p] = to;
        }
        const n = Object.keys(set).length;
        if (n === 0) continue;
        stat.docs++;
        stat.urls += n;
        if (apply && writable) {
          const newBases = Object.entries(set)
            .filter(([k]) => k.endsWith('publicBaseUrl'))
            .map(([, v]) => v);
          const update: Record<string, unknown> = { $set: set };
          if (newBases.length > 0 && Array.isArray(doc.knownPublicBases)) {
            update.$addToSet = { knownPublicBases: { $each: newBases } };
            storageChanged = true;
          }
          const r = await c.updateOne(filter, update);
          if (r.modifiedCount === 1) stat.applied++;
          if (++writes % PAUSE_EVERY === 0) await new Promise((res) => setTimeout(res, PAUSE_MS));
        }
      }
      if (stat.docs || stat.unmapped) {
        if (!writable) stat.skipped = true;
        console.log(JSON.stringify(stat));
        total.docs += stat.docs;
        total.urls += stat.urls;
        total.applied += stat.applied;
        total.unmapped += stat.unmapped;
      }
    }
    if (storageChanged) await onStorageChanged();
    console.log(JSON.stringify({ done: true, apply, current, storageChanged, ...total }));
  } finally {
    await client.close();
  }
}

try {
  await run(process.argv.includes('--apply'), process.argv.includes('--current'));
} catch (err: unknown) {
  console.log(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
  process.exit(1);
}
