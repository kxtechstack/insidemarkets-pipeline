require('dotenv').config();
const { QdrantClient } = require('@qdrant/js-client-rest');

const MODULE_ID = 'ab5dc719-9d19-4e17-af80-5f7179d4e827';
const COLLECTIONS = ['dedup_titles', 'policy_articles'];

const client = new QdrantClient({
  url: process.env.QDRANT_URL,
  apiKey: process.env.QDRANT_API_KEY,
});
const filter = { must: [{ key: 'module_id', match: { value: MODULE_ID } }] };

(async () => {
  const doDelete = process.argv.includes('--delete');
  console.log('Using Qdrant at:', process.env.QDRANT_URL);
  for (const name of COLLECTIONS) {
    const { count } = await client.count(name, { filter, exact: true });
    console.log(`${name}: ${count} match`);
    if (doDelete && count > 0) {
      await client.delete(name, { filter, wait: true });
      const after = await client.count(name, { filter, exact: true });
      console.log(`${name}: deleted. Left now: ${after.count}`);
    }
  }
})();