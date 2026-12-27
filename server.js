import http from 'node:http';
import { randomUUID, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdir, readFile, writeFile, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scrypt = promisify(scryptCb);
const root = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(root, 'data');
const uploadDir = path.join(dataDir, 'uploads');
const dbFile = path.join(dataDir, 'loop.json');
const port = Number(process.env.PORT || 3000);
const maxUploadBytes = 20 * 1024 * 1024;
const sessionTtl = 30 * 24 * 60 * 60 * 1000;
const sessions = new Map();
const limits = new Map();
let db = { users: [], posts: [], likes: [], comments: [] };
let writeQueue = Promise.resolve();

await mkdir(uploadDir, { recursive: true });
try {
  const saved = JSON.parse(await readFile(dbFile, 'utf8'));
  db = { users: saved.users || [], posts: saved.posts || [], likes: saved.likes || [], comments: saved.comments || [] };
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  await saveDb();
}

function saveDb() {
  writeQueue = writeQueue.then(async () => {
    const temp = `${dbFile}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(db), 'utf8');
    await rename(temp, dbFile);
  });
  return writeQueue;
}

function json(res, status, value, extra = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra });
  res.end(JSON.stringify(value));
}

function cookieToken(req) {
  const header = req.headers.cookie || '';
  const entry = header.split(';').map(x => x.trim()).find(x => x.startsWith('loop_session='));
  return entry ? decodeURIComponent(entry.slice('loop_session='.length)) : '';
}

function currentUser(req) {
  const token = cookieToken(req);
  const session = sessions.get(token);
  if (!session || session.expires < Date.now()) {
    if (token) sessions.delete(token);
    return null;
  }
  return db.users.find(user => user.id === session.userId) || null;
}

function safeUser(user) { return { id: user.id, email: user.email, nick: user.nick }; }

function requireUser(req, res) {
  const user = currentUser(req);
  if (!user) json(res, 401, { error: 'Giriş lazımdır.' });
  return user;
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

async function bodyBuffer(req, limit) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > limit) throw Object.assign(new Error('Body çox böyükdür.'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function bodyJson(req, limit = 1024 * 1024) {
  const raw = await bodyBuffer(req, limit);
  try { return JSON.parse(raw.toString('utf8') || '{}'); }
  catch { throw Object.assign(new Error('JSON məlumatı yanlışdır.'), { status: 400 }); }
}

function cleanText(value, max = 160) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}

function validGifUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return false;
  if (value.startsWith('/uploads/')) return /^\/uploads\/[a-f0-9-]+\.(?:gif|png|jpe?g|webp)$/i.test(value);
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && ([
      'media.gifsnap.com', 'gifsnap.com', 'media.giphy.com', 'media.tenor.com',
      'c.tenor.com', 'media.klipy.com', 'cdn.klipy.com', 'media1.giphy.com',
      'media2.giphy.com', 'media3.giphy.com', 'media4.giphy.com'
    ].includes(url.hostname) || url.hostname.endsWith('.public.blob.vercel-storage.com'));
  } catch { return false; }
}

function cleanMedia(input) {
  if (!Array.isArray(input) || input.length > 4) throw Object.assign(new Error('Bir paylaşımda ən çox 4 media ola bilər.'), { status: 400 });
  return input.map(item => {
    if (!validGifUrl(item?.url)) throw Object.assign(new Error('Media linki dəstəklənmir.'), { status: 400 });
    return { type: item.type === 'gif' ? 'gif' : 'image', url: item.url, title: cleanText(item.title, 120) };
  });
}

function takeRate(req, key, max, windowMs) {
  const id = `${req.socket.remoteAddress}:${key}`;
  const now = Date.now();
  let record = limits.get(id);
  if (!record || now - record.start > windowMs) record = { start: now, count: 0 };
  record.count += 1;
  limits.set(id, record);
  return record.count <= max;
}

function makeSession(res, user) {
  const token = randomBytes(32).toString('base64url');
  sessions.set(token, { userId: user.id, expires: Date.now() + sessionTtl });
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `loop_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(sessionTtl / 1000)}${secure}`);
}

function postView(post, viewer) {
  const likes = db.likes.filter(x => x.postId === post.id);
  const comments = db.comments.filter(x => x.postId === post.id).sort((a, b) => a.createdAt - b.createdAt);
  return {
    id: post.id, url: post.url, name: post.name, body: post.body || '', media: Array.isArray(post.media) ? post.media : (post.url ? [{ type: 'gif', url: post.url, title: post.name }] : []), author: post.authorNick, createdAt: post.createdAt,
    initial: post.authorNick.slice(0, 1).toUpperCase(), ago: Math.max(0, Math.floor((Date.now() - post.createdAt) / 60000)),
    likes: likes.length, liked: Boolean(viewer && likes.some(x => x.userId === viewer.id)), mine: Boolean(viewer && post.authorId === viewer.id),
    comments: comments.map(c => ({ id: c.id, url: c.url, body: c.body || '', media: Array.isArray(c.media) ? c.media : (c.url ? [{ type: 'gif', url: c.url }] : []), author: c.authorNick, createdAt: c.createdAt, mine: Boolean(viewer && c.authorId === viewer.id) }))
  };
}

async function route(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);
  if (req.method === 'GET' && pathname === '/api/health') return json(res, 200, { ok: true, service: 'loop' });
  if (req.method === 'GET' && pathname === '/api/me') {
    const user = currentUser(req);
    return json(res, 200, { user: user ? safeUser(user) : null });
  }
  if ((req.method === 'POST' || req.method === 'DELETE') && !sameOrigin(req)) return json(res, 403, { error: 'Cross-origin sorğu rədd edildi.' });

  if (req.method === 'POST' && pathname === '/api/register') {
    if (!takeRate(req, 'register', 8, 60 * 60 * 1000)) return json(res, 429, { error: 'Çox cəhd edildi. Sonra yenidən yoxla.' });
    const input = await bodyJson(req);
    const email = cleanText(input.email, 254).toLowerCase();
    const nick = cleanText(input.nick, 18);
    const pin = String(input.pin || '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(res, 400, { error: 'Email ünvanını yoxla.' });
    if (!/^[\p{L}\p{N}_-]{2,18}$/u.test(nick)) return json(res, 400, { error: 'Nickname 2–18 simvol olmalı, hərf, rəqəm, _ və ya - istifadə etməlidir.' });
    if (!/^\d{4}$/.test(pin)) return json(res, 400, { error: 'PIN 4 rəqəm olmalıdır.' });
    if (db.users.some(u => u.email === email)) return json(res, 409, { error: 'Bu email ilə hesab artıq var. Daxil ol bölməsini seç.' });
    if (db.users.some(u => u.nick.toLocaleLowerCase() === nick.toLocaleLowerCase())) return json(res, 409, { error: 'Bu nickname artıq istifadə olunur.' });
    const salt = randomBytes(16).toString('hex');
    const hash = (await scrypt(pin, salt, 64)).toString('hex');
    const user = { id: randomUUID(), email, nick, pinSalt: salt, pinHash: hash, createdAt: Date.now() };
    db.users.push(user);
    await saveDb();
    makeSession(res, user);
    return json(res, 201, { user: safeUser(user) });
  }

  if (req.method === 'POST' && pathname === '/api/login') {
    if (!takeRate(req, 'login', 30, 15 * 60 * 1000)) return json(res, 429, { error: 'Çox giriş cəhdi. Bir az sonra yenidən yoxla.' });
    const input = await bodyJson(req);
    const email = cleanText(input.email, 254).toLowerCase();
    const pin = String(input.pin || '');
    const user = db.users.find(u => u.email === email);
    if (!user || !/^\d{4}$/.test(pin)) return json(res, 401, { error: 'Email və ya PIN yanlışdır.' });
    const candidate = await scrypt(pin, user.pinSalt, 64);
    const expected = Buffer.from(user.pinHash, 'hex');
    if (candidate.length !== expected.length || !timingSafeEqual(candidate, expected)) return json(res, 401, { error: 'Email və ya PIN yanlışdır.' });
    makeSession(res, user);
    return json(res, 200, { user: safeUser(user) });
  }

  if (req.method === 'POST' && pathname === '/api/logout') {
    const token = cookieToken(req);
    if (token) sessions.delete(token);
    return json(res, 200, { ok: true }, { 'Set-Cookie': 'loop_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' });
  }

  if (req.method === 'GET' && pathname === '/api/feed') {
    const viewer = currentUser(req);
    const posts = [...db.posts].sort((a, b) => b.createdAt - a.createdAt).slice(0, 200).map(p => postView(p, viewer));
    return json(res, 200, { posts });
  }

  if (req.method === 'POST' && pathname === '/api/posts') {
    const user = requireUser(req, res); if (!user) return;
    const input = await bodyJson(req);
    const body = cleanText(input.body, 3000), media = cleanMedia(input.media || []);
    if (!body && !media.length) return json(res, 400, { error: 'Mətn, foto və ya GIF əlavə et.' });
    const post = { id: randomUUID(), url: media[0]?.url || '', name: media[0]?.title || 'Paylaşım', body, media, authorId: user.id, authorNick: user.nick, createdAt: Date.now() };
    db.posts.push(post); await saveDb();
    return json(res, 201, { post: postView(post, user) });
  }

  const postDeleteMatch = pathname.match(/^\/api\/posts\/([a-f0-9-]+)$/i);
  if (req.method === 'DELETE' && postDeleteMatch) {
    const user = requireUser(req, res); if (!user) return;
    const post = db.posts.find(p => p.id === postDeleteMatch[1]);
    if (!post) return json(res, 404, { error: 'GIF tapılmadı.' });
    if (post.authorId !== user.id) return json(res, 403, { error: 'Yalnız öz GIF paylaşımını silə bilərsən.' });
    db.posts = db.posts.filter(p => p.id !== post.id);
    db.likes = db.likes.filter(l => l.postId !== post.id);
    db.comments = db.comments.filter(c => c.postId !== post.id);
    await saveDb(); return json(res, 200, { ok: true });
  }

  const likeMatch = pathname.match(/^\/api\/posts\/([a-f0-9-]+)\/like$/i);
  if (req.method === 'POST' && likeMatch) {
    const user = requireUser(req, res); if (!user) return;
    const post = db.posts.find(p => p.id === likeMatch[1]); if (!post) return json(res, 404, { error: 'GIF tapılmadı.' });
    const found = db.likes.findIndex(x => x.postId === post.id && x.userId === user.id);
    if (found >= 0) db.likes.splice(found, 1); else db.likes.push({ postId: post.id, userId: user.id, createdAt: Date.now() });
    await saveDb(); return json(res, 200, { liked: found < 0, likes: db.likes.filter(x => x.postId === post.id).length });
  }

  const commentMatch = pathname.match(/^\/api\/posts\/([a-f0-9-]+)\/comments$/i);
  if (req.method === 'POST' && commentMatch) {
    const user = requireUser(req, res); if (!user) return;
    const post = db.posts.find(p => p.id === commentMatch[1]); if (!post) return json(res, 404, { error: 'GIF tapılmadı.' });
    const input = await bodyJson(req), body = cleanText(input.body, 2000), media = cleanMedia(input.media || []);
    if (!body && !media.length) return json(res, 400, { error: 'Rəy üçün mətn, foto və ya GIF əlavə et.' });
    const comment = { id: randomUUID(), postId: post.id, url: media[0]?.url || '', body, media, authorId: user.id, authorNick: user.nick, createdAt: Date.now() };
    db.comments.push(comment); await saveDb(); return json(res, 201, { comment: { id: comment.id, url: comment.url, body: comment.body, media: comment.media, author: user.nick, createdAt: comment.createdAt } });
  }

  const commentDeleteMatch = pathname.match(/^\/api\/posts\/([a-f0-9-]+)\/comments\/([a-f0-9-]+)$/i);
  if (req.method === 'DELETE' && commentDeleteMatch) {
    const user = requireUser(req, res); if (!user) return;
    const comment = db.comments.find(c => c.id === commentDeleteMatch[2] && c.postId === commentDeleteMatch[1]);
    if (!comment) return json(res, 404, { error: 'GIF rəyi tapılmadı.' });
    if (comment.authorId !== user.id) return json(res, 403, { error: 'Yalnız öz GIF rəyini silə bilərsən.' });
    db.comments = db.comments.filter(c => c.id !== comment.id);
    await saveDb(); return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/uploads/media') {
    const user = requireUser(req, res); if (!user) return;
    if (!takeRate(req, `upload:${user.id}`, 30, 60 * 60 * 1000)) return json(res, 429, { error: 'Çox GIF yükləndi. Sonra yenidən yoxla.' });
    const type = String(req.headers['content-type'] || '').split(';')[0].toLowerCase();
    const extensions = { 'image/gif': 'gif', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
    if (!extensions[type]) return json(res, 415, { error: 'GIF, PNG, JPG və WebP faylları qəbul edilir.' });
    const bytes = await bodyBuffer(req, maxUploadBytes);
    const signatureOk = type === 'image/gif' ? ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'))
      : type === 'image/png' ? bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
      : type === 'image/jpeg' ? bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
      : bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP';
    if (!signatureOk) return json(res, 415, { error: 'Fayl formatı düzgün deyil.' });
    const filename = `${randomUUID()}.${extensions[type]}`;
    await writeFile(path.join(uploadDir, filename), bytes, { flag: 'wx' });
    return json(res, 201, { url: `/uploads/${filename}` });
  }

  if (req.method === 'GET' && pathname.startsWith('/uploads/')) {
    const name = pathname.slice('/uploads/'.length);
    if (!/^[a-f0-9-]+\.(?:gif|png|jpe?g|webp)$/i.test(name)) return json(res, 404, { error: 'Fayl tapılmadı.' });
    const file = path.join(uploadDir, name);
    const mime = name.endsWith('.png') ? 'image/png' : name.endsWith('.webp') ? 'image/webp' : name.endsWith('.jpg') || name.endsWith('.jpeg') ? 'image/jpeg' : 'image/gif';
    try { await stat(file); res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' }); return res.end(await readFile(file)); }
    catch { return json(res, 404, { error: 'Fayl tapılmadı.' }); }
  }

  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    const html = await readFile(path.join(root, 'index.html'));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin' });
    return res.end(html);
  }
  if (req.method === 'GET' && pathname === '/app.js') {
    const js = await readFile(path.join(root, 'app.js'));
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
    return res.end(js);
  }
  return json(res, 404, { error: 'Səhifə tapılmadı.' });
}

const server = http.createServer(async (req, res) => {
  try { await route(req, res); }
  catch (error) {
    if (!res.headersSent) json(res, error.status || 500, { error: error.status ? error.message : 'Server xətası.' });
    else res.destroy(error);
    if (!error.status) console.error(error);
  }
});
server.listen(port, '0.0.0.0', () => console.log(`LOOP server http://localhost:${port}`));
