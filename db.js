// 所有資料只存在這支手機的 IndexedDB
let db;
export function open() {
  return new Promise((ok, no) => {
    const r = indexedDB.open('meter-map', 1);
    r.onupgradeneeded = () => {
      for (const s of ['routes', 'photos', 'meters', 'tracks']) r.result.createObjectStore(s, { keyPath: 'id' });
    };
    r.onsuccess = () => { db = r.result; db.onversionchange = () => db.close(); ok(); };
    r.onerror = () => no(r.error);
  });
}
function tx(stores, mode, fn) {
  return new Promise((ok, no) => {
    const t = db.transaction(stores, mode, mode === 'readwrite' ? { durability: 'strict' } : undefined);
    const q = fn(t);
    t.oncomplete = () => ok(q?.result);
    t.onerror = t.onabort = () => no(t.error || Error('儲存失敗'));
  });
}
export const all = s => tx([s], 'readonly', t => t.objectStore(s).getAll());
export const get = (s, id) => tx([s], 'readonly', t => t.objectStore(s).get(id));
// 一次寫入／刪除多個項目，全部成功或全部不變
export const write = (puts, dels = []) => {
  const names = [...new Set([...puts, ...dels].map(x => x[0]))];
  if (!names.length) return Promise.resolve();
  return tx(names, 'readwrite', t => {
    for (const [s, v] of puts) t.objectStore(s).put(v);
    for (const [s, id] of dels) t.objectStore(s).delete(id);
  });
};
