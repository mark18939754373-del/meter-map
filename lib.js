// 純函式：距離、分組、照片座標、ZIP。可在 Node 測試。
export function dist(a, b) {
  const R = 6371000, r = Math.PI / 180, dy = (b.lat - a.lat) * r, dx = (b.lon - a.lon) * r;
  const s = Math.sin(dy / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dx / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}
// 距離 radius 公尺內的電表併成一個燈號（以第一顆為中心，避免一路串連）
export function cluster(meters, radius = 12) {
  const groups = [];
  for (const m of meters) {
    if (m.lat == null) continue;
    const g = groups.find(g => Math.abs(g.lat - m.lat) < 0.001 && dist(g, m) <= radius);
    if (g) g.items.push(m); else groups.push({ lat: m.lat, lon: m.lon, items: [m] });
  }
  return groups;
}
// 以 since 之後最新的定位為準；只有在幾乎沒移動時，才改用較早但更準的那筆
export function bestFix(fixes, since) {
  const f = fixes.filter(x => x.t >= since), last = f.at(-1);
  if (!last) return null;
  return f.reduce((b, x) => x.acc < b.acc && dist(x, last) <= Math.max(5, Math.min(last.acc, 25)) ? x : b, last);
}
// 讀照片 EXIF 的座標與拍攝時間（JPEG 與 HEIC 都含 "Exif\0\0" + TIFF）
export function readExif(buf) {
  const u = new Uint8Array(buf), res = { lat: null, lon: null, takenAt: null };
  for (let i = 0; i < u.length - 14; i++) {
    if (u[i] !== 0x45 || u[i + 1] !== 0x78 || u[i + 2] !== 0x69 || u[i + 3] !== 0x66 || u[i + 4] || u[i + 5]) continue;
    const le = u[i + 6] === 0x49 && u[i + 7] === 0x49;
    if (!le && !(u[i + 6] === 0x4d && u[i + 7] === 0x4d)) continue;
    try { parseTiff(new DataView(buf, i + 6), le, res); } catch { /* 損壞的 EXIF 視為沒有資料 */ }
    if (res.lat != null || res.takenAt) return res;
  }
  return res;
}
function parseTiff(d, le, res) {
  const u16 = o => d.getUint16(o, le), u32 = o => d.getUint32(o, le);
  const ifd = o => { const m = {}; for (let n = u16(o), i = 0; i < n; i++) m[u16(o + 2 + i * 12)] = o + 2 + i * 12; return m; };
  const str = e => { const n = u32(e + 4), p = n > 4 ? u32(e + 8) : e + 8; let s = ''; for (let i = 0; i < n; i++) { const c = d.getUint8(p + i); if (c) s += String.fromCharCode(c); } return s; };
  const root = ifd(u32(4));
  if (root[0x8769]) {
    const x = ifd(u32(root[0x8769] + 8));
    const m = x[0x9003] && /^(\d+):(\d+):(\d+) (\d+):(\d+):(\d+)/.exec(str(x[0x9003]));
    if (m) res.takenAt = new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() || null;
  }
  if (root[0x8825]) {
    const g = ifd(u32(root[0x8825] + 8));
    if (g[1] && g[2] && g[3] && g[4]) {
      const dms = e => { const p = u32(e + 8); let v = 0; for (let i = 0; i < 3; i++) v += u32(p + i * 8) / (u32(p + i * 8 + 4) || 1) / 60 ** i; return v; };
      const lat = dms(g[2]) * (str(g[1])[0] === 'S' ? -1 : 1), lon = dms(g[4]) * (str(g[3])[0] === 'W' ? -1 : 1);
      if (isFinite(lat) && isFinite(lon) && (lat || lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) { res.lat = lat; res.lon = lon; }
    }
  }
}
// ---- ZIP（不壓縮；照片本來就是 JPEG）----
const T = new Uint32Array(256).map((_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n; });
export function crc32(u) { let c = -1; for (let i = 0; i < u.length; i++) c = T[(c ^ u[i]) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; }
export class ZipWriter {
  parts = []; dir = []; size = 0;
  add(name, bytes) {
    const n = new TextEncoder().encode(name), crc = crc32(bytes);
    if (this.size + bytes.length > 3.5e9) throw Error('備份檔太大，請改成一條一條路線備份');
    const common = v => { v.u16(20); v.u16(0x800); v.u16(0); v.u16(0); v.u16(0x21); v.u32(crc); v.u32(bytes.length); v.u32(bytes.length); v.u16(n.length); v.u16(0); };
    const l = w(30); l.u32(0x04034b50); common(l);
    const c = w(46); c.u32(0x02014b50); c.u16(20); common(c); c.u16(0); c.u16(0); c.u16(0); c.u32(0); c.u32(this.size);
    this.dir.push(c.a, n);
    this.parts.push(l.a, n, new Blob([bytes])); // Blob 讓瀏覽器可把大量照片移出記憶體
    this.size += 30 + n.length + bytes.length;
  }
  finish() {
    const n = this.dir.length / 2, len = this.dir.reduce((s, a) => s + a.length, 0), e = w(22);
    e.u32(0x06054b50); e.u16(0); e.u16(0); e.u16(n); e.u16(n); e.u32(len); e.u32(this.size); e.u16(0);
    return new Blob([...this.parts, ...this.dir, e.a], { type: 'application/zip' });
  }
}
function w(n) { const a = new Uint8Array(n), d = new DataView(a.buffer); let p = 0; return { a, u16(v) { d.setUint16(p, v, true); p += 2; }, u32(v) { d.setUint32(p, v, true); p += 4; } }; }
export async function openZip(blob) {
  const bad = () => Error('這不是有效的備份檔，或檔案不完整');
  const tail = new DataView(await blob.slice(-22).arrayBuffer());
  if (tail.byteLength < 22 || tail.getUint32(0, true) !== 0x06054b50) throw bad();
  const n = tail.getUint16(10, true), len = tail.getUint32(12, true), off = tail.getUint32(16, true);
  const d = new DataView(await blob.slice(off, off + len).arrayBuffer()), files = new Map();
  for (let p = 0, i = 0; i < n; i++) {
    if (d.getUint32(p, true) !== 0x02014b50) throw bad();
    const nl = d.getUint16(p + 28, true), name = new TextDecoder().decode(new Uint8Array(d.buffer, p + 46, nl));
    files.set(name, { crc: d.getUint32(p + 16, true), size: d.getUint32(p + 24, true), at: d.getUint32(p + 42, true) + 30 + nl });
    p += 46 + nl + d.getUint16(p + 30, true) + d.getUint16(p + 32, true);
  }
  return {
    names: [...files.keys()],
    async read(name) {
      const f = files.get(name); if (!f) return null;
      const u = new Uint8Array(await blob.slice(f.at, f.at + f.size).arrayBuffer());
      if (u.length !== f.size || crc32(u) !== f.crc) throw bad();
      return u;
    }
  };
}
