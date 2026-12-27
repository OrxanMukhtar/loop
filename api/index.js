import { randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { neon } from '@neondatabase/serverless';
import { handleUpload } from '@vercel/blob/client';

export const config = { api: { bodyParser: false } };
const scrypt = promisify(scryptCallback);
const uploadLimit = 20 * 1024 * 1024;
let sqlClient;
let schemaReady;

function sql() {
  const databaseUrl = process.env.DATABASE_URL || process.env.LOOP_DATABASE_URL || process.env.LOOP_DATABASE_URL_UNPOOLED;
  if (!databaseUrl) throw Object.assign(new Error('Neon bağlantısı qurulmayıb.'), { status: 503 });
  if (!sqlClient) sqlClient = neon(databaseUrl);
  return sqlClient;
}
async function ensureSchema() {
  if (!schemaReady) schemaReady = (async () => {
    const db = sql();
    await db`CREATE TABLE IF NOT EXISTS loop_users (id text PRIMARY KEY, email text NOT NULL UNIQUE, nick text NOT NULL, nick_key text NOT NULL UNIQUE, pin_salt text NOT NULL, pin_hash text NOT NULL, created_at bigint NOT NULL)`;
    await db`CREATE TABLE IF NOT EXISTS loop_sessions (token_hash text PRIMARY KEY, user_id text NOT NULL REFERENCES loop_users(id) ON DELETE CASCADE, expires_at bigint NOT NULL)`;
    await db`CREATE TABLE IF NOT EXISTS loop_posts (id text PRIMARY KEY, url text NOT NULL, name text NOT NULL, author_id text NOT NULL REFERENCES loop_users(id), created_at bigint NOT NULL)`;
    await db`ALTER TABLE loop_posts ADD COLUMN IF NOT EXISTS body text NOT NULL DEFAULT ''`;
    await db`ALTER TABLE loop_posts ADD COLUMN IF NOT EXISTS media jsonb NOT NULL DEFAULT '[]'::jsonb`;
    await db`CREATE TABLE IF NOT EXISTS loop_likes (post_id text NOT NULL REFERENCES loop_posts(id) ON DELETE CASCADE, user_id text NOT NULL REFERENCES loop_users(id) ON DELETE CASCADE, created_at bigint NOT NULL, PRIMARY KEY(post_id,user_id))`;
    await db`CREATE TABLE IF NOT EXISTS loop_comments (id text PRIMARY KEY, post_id text NOT NULL REFERENCES loop_posts(id) ON DELETE CASCADE, url text NOT NULL, author_id text NOT NULL REFERENCES loop_users(id), created_at bigint NOT NULL)`;
    await db`ALTER TABLE loop_comments ADD COLUMN IF NOT EXISTS body text NOT NULL DEFAULT ''`;
    await db`ALTER TABLE loop_comments ADD COLUMN IF NOT EXISTS media jsonb NOT NULL DEFAULT '[]'::jsonb`;
  })();
  return schemaReady;
}
function send(res, status, value, extra = {}) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  for (const [key, val] of Object.entries(extra)) res.setHeader(key, val);
  res.end(JSON.stringify(value));
}
function clean(value, max = 160) { return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max); }
function tokenFrom(req) {
  const all = req.headers.cookie || '';
  const item = all.split(';').map(x => x.trim()).find(x => x.startsWith('loop_session='));
  return item ? decodeURIComponent(item.slice(13)) : '';
}
function hashToken(token) { return createHash('sha256').update(token).digest('hex'); }
function secureCookie(req) { return req.headers['x-forwarded-proto'] === 'https' || process.env.NODE_ENV === 'production' ? '; Secure' : ''; }
async function readBody(req, max) {
  const chunks = []; let size = 0;
  for await (const part of req) { size += part.length; if (size > max) throw Object.assign(new Error('Body çox böyükdür.'), { status: 413 }); chunks.push(part); }
  return Buffer.concat(chunks);
}
async function readJson(req) {
  const raw = await readBody(req, 1024 * 1024);
  try { return JSON.parse(raw.toString('utf8') || '{}'); }
  catch { throw Object.assign(new Error('JSON məlumatı yanlışdır.'), { status: 400 }); }
}
function originOkay(req) {
  if (!req.headers.origin) return true;
  try { return new URL(req.headers.origin).host === req.headers.host; } catch { return false; }
}
async function getUser(req) {
  const token = tokenFrom(req); if (!token) return null;
  const rows = await sql()`SELECT u.id,u.email,u.nick FROM loop_sessions s JOIN loop_users u ON u.id=s.user_id WHERE s.token_hash=${hashToken(token)} AND s.expires_at>${Date.now()} LIMIT 1`;
  return rows[0] || null;
}
function userRequired(user, res) { if (!user) { send(res, 401, { error: 'Giriş lazımdır.' }); return false; } return true; }
async function startSession(res, req, user) {
  const token = randomBytes(32).toString('base64url'), expires = Date.now() + 30 * 24 * 60 * 60 * 1000;
  await sql()`INSERT INTO loop_sessions(token_hash,user_id,expires_at) VALUES(${hashToken(token)},${user.id},${expires}) ON CONFLICT(token_hash) DO UPDATE SET expires_at=EXCLUDED.expires_at`;
  res.setHeader('Set-Cookie', `loop_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${secureCookie(req)}`);
}
function validMediaUrl(url) {
  if (typeof url !== 'string' || url.length > 2048) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return false;
    return ['media.gifsnap.com','gifsnap.com','media.giphy.com','media.tenor.com','c.tenor.com','media.klipy.com','cdn.klipy.com','media1.giphy.com','media2.giphy.com','media3.giphy.com','media4.giphy.com'].includes(parsed.hostname) || parsed.hostname.endsWith('.public.blob.vercel-storage.com');
  } catch { return false; }
}
function cleanMedia(input) {
  if (!Array.isArray(input) || input.length > 4) throw Object.assign(new Error('Bir paylaşımda ən çox 4 media ola bilər.'), { status: 400 });
  const media = input.map(item => {
    const type = item?.type === 'gif' ? 'gif' : 'image';
    if (!validMediaUrl(item?.url)) throw Object.assign(new Error('Media linki dəstəklənmir.'), { status: 400 });
    return { type, url: item.url, title: clean(item.title, 120) };
  });
  return media;
}
function mediaList(value, url, title = '') {
  let items = value;
  if (typeof items === 'string') { try { items = JSON.parse(items); } catch { items = []; } }
  return Array.isArray(items) && items.length ? items : (url ? [{ type: 'gif', url, title }] : []);
}
async function feed(req, user) {
  const db = sql();
  const records = await db`SELECT p.id,p.url,p.name,p.body,p.media,p.author_id,p.created_at,u.nick,COUNT(DISTINCT l.user_id)::int AS likes,BOOL_OR(l.user_id=${user?.id || ''}) AS liked FROM loop_posts p JOIN loop_users u ON u.id=p.author_id LEFT JOIN loop_likes l ON l.post_id=p.id GROUP BY p.id,u.nick ORDER BY p.created_at DESC LIMIT 200`;
  if (!records.length) return [];
  const comments = await db`SELECT c.id,c.post_id,c.url,c.body,c.media,c.author_id,c.created_at,u.nick FROM loop_comments c JOIN loop_users u ON u.id=c.author_id WHERE c.post_id IN (SELECT id FROM loop_posts ORDER BY created_at DESC LIMIT 200) ORDER BY c.created_at ASC`;
  const byPost = new Map();
  for (const c of comments) { if (!byPost.has(c.post_id)) byPost.set(c.post_id, []); byPost.get(c.post_id).push({id:c.id,url:c.url,body:c.body||'',media:mediaList(c.media,c.url),author:c.nick,createdAt:Number(c.created_at),mine:Boolean(user&&c.author_id===user.id)}); }
  return records.map(p=>({id:p.id,url:p.url,name:p.name,body:p.body||'',media:mediaList(p.media,p.url,p.name),author:p.nick,initial:p.nick.slice(0,1).toUpperCase(),createdAt:Number(p.created_at),ago:Math.max(0,Math.floor((Date.now()-Number(p.created_at))/60000)),likes:Number(p.likes),liked:Boolean(p.liked),mine:Boolean(user&&p.author_id===user.id),comments:byPost.get(p.id)||[]}));
}
async function handler(req, res) {
  try {
    await ensureSchema();
    const requestUrl = new URL(req.url, `https://${req.headers.host || 'localhost'}`);
    const path = requestUrl.searchParams.get('path') || requestUrl.pathname.replace(/^\/api/, '') || '/';
    const method = req.method || 'GET';
    if ((method === 'POST' || method === 'DELETE') && !originOkay(req)) return send(res, 403, { error: 'Cross-origin sorğu rədd edildi.' });
    if (method === 'GET' && path === '/health') return send(res, 200, { ok:true, service:'loop' });
    if (method === 'GET' && path === '/me') return send(res, 200, { user: await getUser(req) });

    if (method === 'POST' && path === '/register') {
      const input = await readJson(req), email = clean(input.email,254).toLowerCase(), nick = clean(input.nick,18), pin = String(input.pin || '');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return send(res,400,{error:'Email ünvanını yoxla.'});
      if (!/^[\p{L}\p{N}_-]{2,18}$/u.test(nick)) return send(res,400,{error:'Nickname 2–18 simvol olmalıdır.'});
      if (!/^\d{4}$/.test(pin)) return send(res,400,{error:'PIN 4 rəqəm olmalıdır.'});
      const salt=randomBytes(16).toString('hex'), pinHash=(await scrypt(pin,salt,64)).toString('hex'), user={id:randomUUID(),email,nick};
      try { await sql()`INSERT INTO loop_users(id,email,nick,nick_key,pin_salt,pin_hash,created_at) VALUES(${user.id},${email},${nick},${nick.toLocaleLowerCase()},${salt},${pinHash},${Date.now()})`; }
      catch (error) { if (error.code==='23505') return send(res,409,{error:'Email və ya nickname artıq istifadə olunur.'}); throw error; }
      await startSession(res,req,user); return send(res,201,{user});
    }

    if (method === 'POST' && path === '/login') {
      const input=await readJson(req),email=clean(input.email,254).toLowerCase(),pin=String(input.pin||'');
      const found=await sql()`SELECT id,email,nick,pin_salt,pin_hash FROM loop_users WHERE email=${email} LIMIT 1`, user=found[0];
      if (!user || !/^\d{4}$/.test(pin)) return send(res,401,{error:'Email və ya PIN yanlışdır.'});
      const candidate=await scrypt(pin,user.pin_salt,64),expected=Buffer.from(user.pin_hash,'hex');
      if (candidate.length!==expected.length || !timingSafeEqual(candidate,expected)) return send(res,401,{error:'Email və ya PIN yanlışdır.'});
      const safe={id:user.id,email:user.email,nick:user.nick}; await startSession(res,req,safe); return send(res,200,{user:safe});
    }
    if (method === 'POST' && path === '/logout') {
      const token=tokenFrom(req); if(token) await sql()`DELETE FROM loop_sessions WHERE token_hash=${hashToken(token)}`;
      return send(res,200,{ok:true},{'Set-Cookie':`loop_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureCookie(req)}`});
    }
    if (method === 'GET' && path === '/feed') return send(res,200,{posts:await feed(req,await getUser(req))});

    if (method === 'POST' && path === '/posts') {
      const user=await getUser(req);if(!userRequired(user,res))return;
      const input=await readJson(req),body=clean(input.body,3000),media=cleanMedia(input.media||[]);
      if(!body&&!media.length)return send(res,400,{error:'Mətn, foto və ya GIF əlavə et.'});
      const post={id:randomUUID(),url:media[0]?.url||'',name:media[0]?.title||'Paylaşım',body,media,createdAt:Date.now()};
      await sql()`INSERT INTO loop_posts(id,url,name,author_id,created_at,body,media) VALUES(${post.id},${post.url},${post.name},${user.id},${post.createdAt},${post.body},${JSON.stringify(media)}::jsonb)`;
      return send(res,201,{post:{...post,author:user.nick,initial:user.nick.slice(0,1).toUpperCase(),ago:0,likes:0,liked:false,comments:[]}});
    }
    const postDelete=path.match(/^\/posts\/([a-f0-9-]+)$/i);
    if(method==='DELETE'&&postDelete){
      const user=await getUser(req);if(!userRequired(user,res))return;
      const deleted=await sql()`DELETE FROM loop_posts WHERE id=${postDelete[1]} AND author_id=${user.id} RETURNING id`;
      if(!deleted.length){const exists=await sql()`SELECT id FROM loop_posts WHERE id=${postDelete[1]} LIMIT 1`;return send(res,exists.length?403:404,{error:exists.length?'Yalnız öz GIF paylaşımını silə bilərsən.':'GIF tapılmadı.'});}
      return send(res,200,{ok:true});
    }
    const like = path.match(/^\/posts\/([a-f0-9-]+)\/like$/i);
    if (method==='POST'&&like) {
      const user=await getUser(req);if(!userRequired(user,res))return;
      const postId=like[1],exists=await sql()`SELECT id FROM loop_posts WHERE id=${postId} LIMIT 1`;if(!exists.length)return send(res,404,{error:'GIF tapılmadı.'});
      const current=await sql()`SELECT user_id FROM loop_likes WHERE post_id=${postId} AND user_id=${user.id} LIMIT 1`;
      if(current.length)await sql()`DELETE FROM loop_likes WHERE post_id=${postId} AND user_id=${user.id}`;else await sql()`INSERT INTO loop_likes(post_id,user_id,created_at) VALUES(${postId},${user.id},${Date.now()}) ON CONFLICT DO NOTHING`;
      const count=await sql()`SELECT COUNT(*)::int AS count FROM loop_likes WHERE post_id=${postId}`;return send(res,200,{liked:!current.length,likes:Number(count[0].count)});
    }
    const comment=path.match(/^\/posts\/([a-f0-9-]+)\/comments$/i);
    if(method==='POST'&&comment){const user=await getUser(req);if(!userRequired(user,res))return;const postId=comment[1],input=await readJson(req),body=clean(input.body,2000),media=cleanMedia(input.media||[]);if(!body&&!media.length)return send(res,400,{error:'Rəy üçün mətn, foto və ya GIF əlavə et.'});const exists=await sql()`SELECT id FROM loop_posts WHERE id=${postId} LIMIT 1`;if(!exists.length)return send(res,404,{error:'Paylaşım tapılmadı.'});const item={id:randomUUID(),url:media[0]?.url||'',body,media,createdAt:Date.now()};await sql()`INSERT INTO loop_comments(id,post_id,url,author_id,created_at,body,media) VALUES(${item.id},${postId},${item.url},${user.id},${item.createdAt},${item.body},${JSON.stringify(media)}::jsonb)`;return send(res,201,{comment:{...item,author:user.nick}});}
    const commentDelete=path.match(/^\/posts\/([a-f0-9-]+)\/comments\/([a-f0-9-]+)$/i);
    if(method==='DELETE'&&commentDelete){
      const user=await getUser(req);if(!userRequired(user,res))return;
      const found=await sql()`SELECT author_id FROM loop_comments WHERE id=${commentDelete[2]} AND post_id=${commentDelete[1]} LIMIT 1`;
      if(!found.length)return send(res,404,{error:'GIF rəyi tapılmadı.'});
      if(found[0].author_id!==user.id)return send(res,403,{error:'Yalnız öz GIF rəyini silə bilərsən.'});
      await sql()`DELETE FROM loop_comments WHERE id=${commentDelete[2]} AND post_id=${commentDelete[1]}`;
      return send(res,200,{ok:true});
    }
    if(method==='POST'&&path==='/uploads/gif'){
      if(!process.env.BLOB_READ_WRITE_TOKEN)return send(res,503,{error:'GIF yaddaşı qoşulmayıb.'});
      const body=await readJson(req);
      const webRequest=new Request(`https://${req.headers.host||'localhost'}${req.url}`,{method:'POST',headers:{'content-type':'application/json',cookie:req.headers.cookie||'',origin:req.headers.origin||''},body:JSON.stringify(body)});
      const result=await handleUpload({
        body,
        request:webRequest,
        onBeforeGenerateToken:async(pathname)=>{
          const user=await getUser(req);
          if(!user)throw Object.assign(new Error('Giriş lazımdır.'),{status:401});
          if(!pathname.startsWith('loop/'))throw Object.assign(new Error('Yalnız LOOP GIF-ləri yükləmək olar.'),{status:400});
          return {allowedContentTypes:['image/gif','image/jpeg','image/png','image/webp'],maximumSizeInBytes:uploadLimit,addRandomSuffix:true,tokenPayload:user.id};
        },
        onUploadCompleted:async({blob})=>{if(!validMediaUrl(blob.url))throw new Error('Yüklənmiş media linki yanlışdır.');}
      });
      return send(res,200,result);
    }
    return send(res,404,{error:'API route tapılmadı.'});
  } catch (error) {
    console.error('LOOP API:',error);
    if(!res.headersSent)return send(res,error.status||500,{error:error.status?error.message:'Server xətası.'});
    res.end();
  }
}
export default handler;
