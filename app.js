import { upload as uploadBlob } from '@vercel/blob/client';

const $ = selector => document.querySelector(selector);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
let user = null, posts = [], sortMode = 'time', commentTarget = null, searchTimer, searchPage = 1, lastQuery = '', searchController = null, searchSequence = 0;
let feedRefreshing = false;
const openThreads = new Set();
const gifSearchCache = new Map();
const feedChannel = 'BroadcastChannel' in window ? new BroadcastChannel('loop-feed') : null;
if (feedChannel) feedChannel.onmessage = () => refreshFeed();
const pickerModal = $('#picker'), searchInput = $('#search'), results = $('#pickerGrid');

async function request(url, options = {}) {
  const response = await fetch(url, { credentials: 'same-origin', ...options });
  let data = {};
  try { data = await response.json(); } catch { /* keep empty response */ }
  if (!response.ok) throw new Error(data.error || `Sorğu alınmadı (${response.status}).`);
  return data;
}
function toast(message) {
  const element = $('#toast'); element.textContent = message; element.classList.add('show');
  clearTimeout(toast.timer); toast.timer = setTimeout(() => element.classList.remove('show'), 2400);
}
function showAuth(mode) {
  $('#authTitle').textContent = mode === 'signup' ? 'Otağa xoş gəldin.' : 'Yenidən xoş gəldin.';
  $('#authBlurb').textContent = mode === 'signup' ? 'Email, nickname və şəxsi PIN ilə hesabını yarat.' : 'Email və PIN ilə hesabına daxil ol.';
  $('#nickField').style.display = mode === 'signup' ? 'block' : 'none';
  $('#nick').required = mode === 'signup';
  $('#authSubmit').textContent = mode === 'signup' ? 'Hesab yarat →' : 'Daxil ol →';
  $('#authSwitchText').textContent = mode === 'signup' ? 'Artıq hesabın var?' : 'Yeni istifadəçisən?';
  $('#authSwitch').textContent = mode === 'signup' ? 'Daxil ol' : 'Hesab yarat';
  $('#signupForm').dataset.mode = mode;
  $('#formError').textContent = '';
  $('#signup').classList.remove('hidden');
}
function setUser(next) {
  user = next;
  $('#signup').classList.add('hidden');
  $('#profileName').textContent = user.nick;
  $('#profileAvatar').textContent = user.nick.slice(0, 1).toUpperCase();
  applyBackground(localStorage.getItem(backgroundKey()));
}
function backgroundKey() { return `loopBg:${user?.email || 'guest'}`; }
function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('loopTheme', theme);
  const dark = theme === 'dark';
  $('#themeToggle').textContent = dark ? '☀' : '☾';
  $('#themeToggle').setAttribute('aria-label', dark ? 'İşıqlı rejimə keç' : 'Qaranlıq rejimə keç');
  $('#themeToggle').title = dark ? 'İşıqlı rejimə keç' : 'Qaranlıq rejimə keç';
  document.querySelector('meta[name="theme-color"]').content = dark ? '#111927' : '#e3e8eb';
}
setTheme(document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');
$('#themeToggle').onclick = () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
function announceFeedChange() { feedChannel?.postMessage({ type: 'feed-changed', at: Date.now() }); }

function ageLabel(minutes) {
  if (minutes < 1) return 'indi';
  if (minutes < 60) return `${minutes} dəq əvvəl`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} saat əvvəl`;
  return `${Math.floor(minutes / 1440)} gün əvvəl`;
}
function commentMarkup(comment, postId) {
  return `<div class="reaction"><img src="${esc(comment.url)}" alt="GIF rəy"><span><b>${esc(comment.author)}</b> GIF ilə reaksiya verdi</span>${comment.mine ? `<button class="delete-comment" data-delete-comment="${esc(comment.id)}" data-post-id="${esc(postId)}" type="button" aria-label="GIF rəyini sil" title="Rəyi sil">×</button>` : ''}</div>`;
}
function renderFeed() {
  document.querySelectorAll('.thread.open').forEach(thread => openThreads.add(thread.id.slice('thread-'.length)));
  const list = [...posts];
  if (sortMode === 'name') list.sort((a, b) => a.author.localeCompare(b.author, 'az'));
  if (sortMode === 'likes') list.sort((a, b) => b.likes - a.likes);
  if (sortMode === 'time') list.sort((a, b) => b.createdAt - a.createdAt);
  $('#postCount').textContent = `${list.length} GIF`;
  if (!list.length) {
    $('#grid').innerHTML = '<div class="empty"><b>Axın hələ sakitdir ✨</b>İlk GIF-i sən paylaş.</div>';
    return;
  }
  $('#grid').innerHTML = list.map(post => `<article class="post" data-post="${esc(post.id)}">
    <div class="post-top"><div class="userpic">${esc(post.initial || post.author.slice(0, 1))}</div><div class="byline"><strong>${esc(post.author)}</strong><small>${ageLabel(post.ago)}</small></div><span class="post-title">${esc(post.name)}</span>${post.mine ? `<button class="delete-control" data-delete-post="${esc(post.id)}" type="button" aria-label="GIF paylaşımını sil">Sil</button>` : ''}</div>
    <div class="media"><img src="${esc(post.url)}" alt="${esc(post.name)} GIF" loading="lazy"></div>
    <div class="actions"><button class="action ${post.liked ? 'liked' : ''}" data-like="${esc(post.id)}" type="button" aria-label="Bəyən">${post.liked ? '♥' : '♡'} &nbsp;${post.likes} like</button><button class="action" data-comment="${esc(post.id)}" type="button">GIF rəy · ${post.comments.length}</button><button class="action" data-share="${esc(post.id)}" type="button">↗ Paylaş</button></div>
    <div class="thread" id="thread-${esc(post.id)}">${post.comments.length ? post.comments.map(comment => commentMarkup(comment, post.id)).join('') : '<div class="thread-empty">Hələ GIF rəyi yoxdur.</div>'}<button class="comment-add" data-add-comment="${esc(post.id)}" type="button">＋ GIF ilə rəy bildir</button><button class="upload-comment" data-upload-comment="${esc(post.id)}" type="button">＋ Telefondan GIF</button><input data-file-comment="${esc(post.id)}" type="file" accept="image/gif,.gif" hidden></div>
  </article>`).join('');
  $('#grid').querySelectorAll('[data-like]').forEach(button => button.onclick = async () => {
    button.disabled = true;
    try { await request(`/api/posts/${encodeURIComponent(button.dataset.like)}/like`, { method: 'POST' }); announceFeedChange(); await refreshFeed(); }
    catch (error) { toast(error.message); }
    finally { button.disabled = false; }
  });
  $('#grid').querySelectorAll('.thread').forEach(thread => { if (openThreads.has(thread.id.slice('thread-'.length))) thread.classList.add('open'); });
  $('#grid').querySelectorAll('[data-comment]').forEach(button => button.onclick = () => {
    const id = button.dataset.comment, thread = $('#thread-' + CSS.escape(id));
    const isOpen = thread.classList.toggle('open');
    if (isOpen) openThreads.add(id); else openThreads.delete(id);
  });
  $('#grid').querySelectorAll('[data-add-comment]').forEach(button => button.onclick = () => { commentTarget = button.dataset.addComment; openPicker({ preserveCommentTarget: true }); });
  $('#grid').querySelectorAll('[data-upload-comment]').forEach(button => button.onclick = () => $(`[data-file-comment="${CSS.escape(button.dataset.uploadComment)}"]`).click());
  $('#grid').querySelectorAll('[data-file-comment]').forEach(input => input.onchange = async () => {
    const file = input.files?.[0]; input.value = ''; if (!file) return;
    if (file.type !== 'image/gif' && !file.name.toLowerCase().endsWith('.gif')) return toast('Yalnız GIF faylı seç.');
    if (file.size > 20 * 1024 * 1024) return toast('GIF 20 MB-dan kiçik olmalıdır.');
    try {
      const uploaded = await uploadBlob(`loop/${crypto.randomUUID()}.gif`, file, { access: 'public', handleUploadUrl: '/api/uploads/gif' });
      await request(`/api/posts/${encodeURIComponent(input.dataset.fileComment)}/comments`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: uploaded.url }) });
      announceFeedChange(); await refreshFeed(); toast('Telefon GIF-i rəyə əlavə olundu ✨');
    } catch (error) { toast(error.message); }
  });
  $('#grid').querySelectorAll('[data-share]').forEach(button => button.onclick = () => sharePost(button.dataset.share));
  $('#grid').querySelectorAll('[data-delete-post]').forEach(button => button.onclick = () => deletePost(button.dataset.deletePost));
  $('#grid').querySelectorAll('[data-delete-comment]').forEach(button => button.onclick = () => deleteComment(button.dataset.postId, button.dataset.deleteComment));
}
async function refreshFeed() {
  if (feedRefreshing) return;
  feedRefreshing = true;
  try { const data = await request(`/api/feed?_=${Date.now()}`, { cache: 'no-store', headers: { 'Cache-Control': 'no-cache' } }); posts = data.posts; renderFeed(); }
  catch (error) { toast(error.message); }
  finally { feedRefreshing = false; }
}
async function deletePost(id) {
  if (!confirm('Bu GIF paylaşımını silmək istəyirsən?')) return;
  try { await request(`/api/posts/${encodeURIComponent(id)}`, { method: 'DELETE' }); announceFeedChange(); await refreshFeed(); toast('GIF paylaşımı silindi.'); }
  catch (error) { toast(error.message); }
}
async function deleteComment(postId, commentId) {
  if (!confirm('Bu GIF rəyini silmək istəyirsən?')) return;
  try { await request(`/api/posts/${encodeURIComponent(postId)}/comments/${encodeURIComponent(commentId)}`, { method: 'DELETE' }); announceFeedChange(); await refreshFeed(); toast('GIF rəyi silindi.'); }
  catch (error) { toast(error.message); }
}
async function sharePost(id) {
  const post = posts.find(item => item.id === id); if (!post) return;
  const link = new URL(post.url, location.origin).href;
  try {
    if (navigator.share) await navigator.share({ title: 'LOOP GIF', text: `${post.author} GIF paylaşdı`, url: link });
    else if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(link); toast('GIF linki kopyalandı'); }
    else window.prompt('GIF linkini köçür:', link);
  } catch (error) { if (error.name !== 'AbortError') toast('Linki paylaşmaq alınmadı.'); }
}

$('#authSwitch').onclick = () => showAuth($('#signupForm').dataset.mode === 'signup' ? 'login' : 'signup');
$('#signupForm').onsubmit = async event => {
  event.preventDefault();
  const mode = $('#signupForm').dataset.mode;
  const payload = { email: $('#email').value.trim(), pin: $('#pin').value };
  if (mode === 'signup') payload.nick = $('#nick').value.trim();
  try {
    const data = await request(`/api/${mode === 'signup' ? 'register' : 'login'}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    setUser(data.user); await refreshFeed(); toast(`Xoş gəldin, ${data.user.nick}!`);
  } catch (error) { $('#formError').textContent = error.message; }
};
$('#profile').onclick = async () => {
  if (!user) return showAuth('login');
  try { await request('/api/logout', { method: 'POST' }); } catch { /* clear local UI even if disconnected */ }
  user = null; $('#profileName').textContent = 'Qonaq'; $('#profileAvatar').textContent = '?'; showAuth('login');
};

const topicNames = ['Gülməli', 'Pişik', 'Sevinc', 'Futbol', 'Salam', 'Sevgi', 'Rəqs', 'Təəccüb'];
$('#topics').innerHTML = topicNames.map(topic => `<button class="topic" type="button" data-topic="${esc(topic)}">${esc(topic)}</button>`).join('');
function libraryName(gif) {
  const ref = `${gif.url || ''} ${gif.content_id || ''}`.toLowerCase();
  if (ref.includes('giphy_') || ref.includes('giphy:')) return 'GIPHY';
  if (ref.includes('klipy_') || ref.includes('klipy:')) return 'KLIPY';
  return 'TENOR';
}
async function searchGifs(query, reset = true) {
  if (reset) { searchPage = 1; results.innerHTML = ''; }
  lastQuery = query; $('#apiHint').textContent = 'GIF-lər axtarılır…'; $('#moreGifs').style.display = 'none';
  const sequence = ++searchSequence;
  searchController?.abort();
  const controller = new AbortController(); searchController = controller;
  try {
    const page = searchPage;
    const cacheKey = `${query.toLocaleLowerCase()}|${page}`;
    let data = gifSearchCache.get(cacheKey);
    if (!data) {
      const endpoint = new URL('https://gifsnap.com/api/v1/gifs/search');
      endpoint.search = new URLSearchParams({ q: query, page: String(page), limit: '36' });
      const response = await fetch(endpoint, { signal: controller.signal });
      if (!response.ok) throw new Error('GIF axtarışı alınmadı.');
      data = await response.json();
      if (gifSearchCache.size > 90) gifSearchCache.clear();
      gifSearchCache.set(cacheKey, data);
    }
    if (sequence !== searchSequence || controller.signal.aborted) return;
    if (reset && !data.data?.length) results.innerHTML = '<div class="empty">Bu mövzuda GIF tapılmadı. Başqa söz yoxla.</div>';
    for (const gif of data.data || []) {
      if (!gif.url || results.querySelector(`[data-gif-url="${CSS.escape(gif.url)}"]`)) continue;
      const button = document.createElement('button'); button.className = 'pick'; button.type = 'button'; button.title = `${gif.title || query} · ${libraryName(gif)}`; button.dataset.gifUrl = gif.url;
      const image = document.createElement('img'); image.src = gif.animated_preview?.url || gif.preview_url || gif.url; image.alt = gif.title || query; image.loading = 'lazy'; button.append(image);
      const source = document.createElement('span'); source.className = 'pick-source'; source.textContent = libraryName(gif); button.append(source);
      button.onclick = () => selectGif(gif, query); results.append(button);
    }
    searchPage = data.pagination?.next_page || 0; $('#moreGifs').style.display = data.pagination?.has_next ? 'block' : 'none';
    $('#apiHint').textContent = `“${query}” mövzusu üzrə ${data.pagination?.total ?? data.data?.length ?? 0} nəticə`;
  } catch (error) { if (error.name !== 'AbortError' && sequence === searchSequence) $('#apiHint').textContent = error.message; }
}
async function selectGif(gif, query) {
  const item = { url: gif.url, title: gif.title || query };
  try {
    if (commentTarget) {
      await request(`/api/posts/${encodeURIComponent(commentTarget)}/comments`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(item) });
      commentTarget = null; closePicker(); announceFeedChange(); await refreshFeed(); toast('GIF rəy əlavə olundu ✨');
    } else {
      await request('/api/posts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ gif: item }) });
      closePicker(); announceFeedChange(); await refreshFeed(); toast('GIF otağa göndərildi ✨');
    }
  } catch (error) { toast(error.message); }
}
function openPicker(options = {}) {
  if (!user) return showAuth('login');
  if (!options.preserveCommentTarget) commentTarget = null;
  searchInput.value = ''; results.innerHTML = ''; $('#apiHint').textContent = 'Mövzu yaz və GIF seç.'; $('#moreGifs').style.display = 'none'; pickerModal.classList.remove('hidden'); searchInput.focus();
}
function closePicker() { pickerModal.classList.add('hidden'); commentTarget = null; searchController?.abort(); }
$('#openPicker').onclick = $('#topSend').onclick = openPicker;
$('#emojiBtn').onclick = openPicker;
$('#closePicker').onclick = closePicker;
pickerModal.onclick = event => { if (event.target === pickerModal) closePicker(); };
$('#topics').querySelectorAll('[data-topic]').forEach(button => button.onclick = () => { searchInput.value = button.dataset.topic; searchGifs(button.dataset.topic, true); });
searchInput.oninput = () => {
  clearTimeout(searchTimer); const query = searchInput.value.trim();
  searchController?.abort(); searchSequence++;
  if (!query) { results.innerHTML = ''; $('#apiHint').textContent = 'Mövzu yaz və GIF seç.'; $('#moreGifs').style.display = 'none'; return; }
  if (query.length < 2) { results.innerHTML = ''; $('#apiHint').textContent = 'Daha dəqiq nəticə üçün yazmağa davam et…'; return; }
  searchTimer = setTimeout(() => searchGifs(query, true), 90);
};
$('#moreGifs').onclick = () => { if (searchPage) searchGifs(lastQuery, false); };
document.querySelectorAll('[data-sort]').forEach(button => button.onclick = () => {
  sortMode = button.dataset.sort; document.querySelectorAll('[data-sort]').forEach(item => item.classList.toggle('active', item === button)); renderFeed();
});

const backgrounds = [['Pearl', 'linear-gradient(130deg,#ffe6d5,#c6e2e6,#bcb3ef)'], ['Lagoon', 'linear-gradient(130deg,#b8eee3,#7995d7,#dee3e5)'], ['Sunset', 'linear-gradient(130deg,#ffcfad,#eab0c9,#9f95d8)'], ['Forest', 'https://images.unsplash.com/photo-1448375240586-882707db888b?w=1400&q=85'], ['Ocean', 'https://images.unsplash.com/photo-1518837695005-2083093ee35b?w=1400&q=85'], ['Mountains', 'https://images.unsplash.com/photo-1464822759023-fed622ff2c3b?w=1400&q=85']];
function applyBackground(value) {
  if (!value) { localStorage.removeItem(backgroundKey()); document.body.style.backgroundImage = ''; return; }
  localStorage.setItem(backgroundKey(), value);
  document.body.style.backgroundImage = value.startsWith('linear-gradient') ? value : `linear-gradient(#27374824,#27374824),url("${value}")`;
}
function drawBackgrounds() {
  $('#bgOptions').innerHTML = backgrounds.map(([name, value]) => `<button class="bg-choice" type="button" data-bg="${esc(value)}" style="background-image:${value.startsWith('linear') ? value : `url('${value}')`}">${name}</button>`).join('');
  $('#bgOptions').querySelectorAll('[data-bg]').forEach(button => button.onclick = () => { applyBackground(button.dataset.bg); toast(`${button.textContent} fonu seçildi`); });
}
$('#openBg').onclick = () => { if (!user) return showAuth('login'); $('#backgroundModal').classList.remove('hidden'); drawBackgrounds(); };
$('#closeBg').onclick = () => $('#backgroundModal').classList.add('hidden');
$('#resetBg').onclick = () => { applyBackground(''); toast('Standart fon bərpa olundu'); };
$('#bgUpload').onchange = event => {
  const file = event.target.files?.[0]; if (!file) return; if (!file.type.startsWith('image/')) return toast('Şəkil faylı seç.');
  const reader = new FileReader(); reader.onload = () => applyBackground(reader.result); reader.readAsDataURL(file);
};
$('#backgroundModal').onclick = event => { if (event.target === $('#backgroundModal')) $('#backgroundModal').classList.add('hidden'); };

async function boot() {
  try {
    const data = await request('/api/me');
    if (data.user) setUser(data.user); else showAuth('signup');
  } catch { showAuth('signup'); }
  await refreshFeed();
  if (user) applyBackground(localStorage.getItem(backgroundKey()));
}
boot();
setInterval(() => { if (!document.hidden) refreshFeed(); }, 2500);
window.addEventListener('focus', () => refreshFeed());
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshFeed(); });
