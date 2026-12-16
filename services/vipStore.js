'use strict';
const { collection, WRITE_OPTIONS, isDuplicate } = require('./reliability/store');

// VIP receipts deliberately have no purgeAt: an old EventSub delivery must not
// extend a VIP again after routine inbox retention has elapsed.
function createVipStore({ scope, getCollection = collection, now = () => Date.now() } = {}) {
  if (!scope) throw new Error('A VIP store scope is required.');
  const key = (kind, id) => `vip:${scope}:${kind}:${id}`;
  const query = (kind, fields = {}) => ({ kind: `vip_${kind}`, vipScope: scope, ...fields });
  const clean = (value) => {
    const result = { ...value };
    delete result._id; delete result.kind; delete result.vipScope; delete result.createdAt;
    return result;
  };
  return {
    async initialize() {
      await getCollection().createIndex({ kind: 1, vipScope: 1, rewardId: 1, phase: 1 }, { name: 'vip_reward_history' });
      await getCollection().createIndex({ kind: 1, vipScope: 1, status: 1, availableAt: 1 }, { name: 'vip_work' });
      await getCollection().createIndex({ kind: 1, vipScope: 1, expiresAt: 1 }, { name: 'vip_expiry' });
    },
    async count(kind, fields) {
      return getCollection().countDocuments(query(kind, fields), { maxTimeMS: 5000 });
    },
    async get(kind, id) { return getCollection().findOne({ _id: key(kind, id) }, { maxTimeMS: 5000 }); },
    async insert(kind, id, value) {
      try {
        await getCollection().updateOne({ _id: key(kind, id) }, { $setOnInsert: {
          ...clean(value), ...query(kind), id, createdAt: new Date(now()), updatedAt: new Date(now())
        } }, { ...WRITE_OPTIONS, upsert: true });
      } catch (err) { if (!isDuplicate(err)) throw err; }
      return this.get(kind, id);
    },
    async set(kind, id, value) {
      await getCollection().updateOne({ _id: key(kind, id) }, {
        $set: { ...clean(value), ...query(kind), id, updatedAt: new Date(now()) },
        $setOnInsert: { createdAt: new Date(now()) }
      }, { ...WRITE_OPTIONS, upsert: true });
      return this.get(kind, id);
    },
    async list(kind, fields = {}, { limit = 1000, sort = { createdAt: 1 } } = {}) {
      return getCollection().find(query(kind, fields), { maxTimeMS: 5000 }).sort(sort).limit(limit).toArray();
    }
  };
}

module.exports = { createVipStore };
