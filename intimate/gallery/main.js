/* Shared wedding album — used by two pages:
   intimate/gallery/  (album link)  carousel + album grid; admin: "Quản trị" -> Cognito login -> delete
   intimate/upload/   (QR code)     the same page plus the upload button: temporary upload-only credentials
                                    from the Cognito identity pool -> S3 original/<uuid>.<ext>
                                    -> Lambda -> gallery/<uuid>.webp
   What runs depends on which elements the page contains (see "start" below). */
import { signS3, getCredentials, startLogin, finishLogin, logoutUrl, tokenExpiry } from './aws.js';

const C = window.GALLERY || {};
const $ = s => document.querySelector(s);
const configured = !!(C.region && C.identityPoolId && C.bucket && C.cdnDomain);
const adminConfigured = configured && !!(C.cognito?.domain && C.cognito?.clientId && C.cognito?.userPoolId);
const cdn = `https://${C.cdnDomain}`;
const manifestUrl = `${cdn}/${C.photoPrefix}index.json`;
const maxBytes = (C.maxUploadMb || 30) * 1024 * 1024;

// The login must return to the exact URL registered in Cognito.
const redirectUri = (() => {
  const here = location.origin + location.pathname.replace(/index\.html$/, '');
  try { return C.galleryUrl && new URL(C.galleryUrl).origin === location.origin ? C.galleryUrl : here; }
  catch { return here; }
})();
const loginCfg = { domain: C.cognito?.domain, clientId: C.cognito?.clientId, redirectUri };
const loginKey = C.cognito ? `cognito-idp.${C.region}.amazonaws.com/${C.cognito.userPoolId}` : '';

let photos = [];
let idToken = null;          // admin only
let creds = null;            // current temporary AWS credentials
let credsFor = null;         // 'guest' | 'admin'

/* ---------- small UI helpers ---------- */
const make = (tag, props = {}) => Object.assign(document.createElement(tag), props);
function notice(text) {
  const n = $('#notice');
  n.textContent = text || '';
  n.hidden = !text;
}
const status = text => { $('#upload-status').textContent = text; };

/* ---------- credentials ---------- */
async function credentials(kind) {
  const fresh = creds && credsFor === kind && creds.expiration - Date.now() > 5 * 60e3;
  if (fresh) return creds;
  const logins = kind === 'admin' ? { [loginKey]: idToken } : {};
  creds = await getCredentials({ region: C.region, identityPoolId: C.identityPoolId, logins });
  credsFor = kind;
  return creds;
}

/* ---------- gallery ---------- */
async function loadManifest() {
  try {
    const res = await fetch(manifestUrl, { cache: 'no-store' });
    if (res.status === 403 || res.status === 404) return []; // nothing processed yet
    if (!res.ok) throw new Error(res.status);
    return (await res.json()).photos || [];
  } catch {
    return null; // keep what is on screen
  }
}

/* Album grid: thumbnails, shown in batches, updated in place.
   - Tiles use gallery/thumb/<id>.webp (~20-40 KB); the lightbox opens the 1600 px photo.
   - Only BATCH tiles are built at first; more are appended as the guest nears the bottom.
   - On refresh, new photos are prepended and deleted ones removed — nothing else is rebuilt,
     so scrolling and loaded images are not disturbed during the party. */
const BATCH = 60;
const tiles = new Map(); // key -> <li>, always the first tiles.size photos of `photos`
const thumbUrl = p => `${cdn}/${p.thumb || p.key}`;

// Maple leaf fading in and out (gallery.css .loading) on `host` until `img` has loaded, or finally failed.
function showLeaf(img, host, fallback) {
  host.classList.add('loading');
  img.addEventListener('load', () => host.classList.remove('loading'));
  img.addEventListener('error', () => {
    if (fallback && img.src !== fallback) img.src = fallback;
    else host.classList.remove('loading');
  });
}

function tile(p) {
  const li = make('li', { className: 'g-tile' });
  li.dataset.key = p.key;
  const btn = make('button', { type: 'button', className: 'g-open', ariaLabel: 'Xem ảnh' });
  const img = make('img', { src: thumbUrl(p), alt: '', loading: 'lazy', decoding: 'async' });
  showLeaf(img, li, `${cdn}/${p.key}`); // no thumbnail -> full photo
  btn.appendChild(img);
  btn.addEventListener('click', () => openLightbox(photos.findIndex(x => x.key === p.key)));
  li.appendChild(btn);
  if (idToken) {
    const del = make('button', { type: 'button', className: 'g-del', ariaLabel: 'Xoá ảnh', textContent: 'Xoá' });
    del.addEventListener('click', () => removePhoto(p, li, del));
    li.appendChild(del);
  }
  tiles.set(p.key, li);
  return li;
}

function updateMeta() {
  $('#empty').hidden = photos.length > 0;
  $('#photo-count').textContent = photos.length ? `· ${photos.length}` : '';
}

// Full rebuild: first load, entering/leaving admin mode. Keeps how far the guest had scrolled.
function render() {
  const count = Math.min(Math.max(tiles.size, BATCH), photos.length);
  tiles.clear();
  $('#grid').replaceChildren(...photos.slice(0, count).map(tile));
  updateMeta();
}

function showMore() {
  const next = photos.slice(tiles.size, tiles.size + BATCH);
  if (next.length) $('#grid').append(...next.map(tile));
}

// Incremental update from a fresh manifest.
function update(list) {
  const keep = new Set(list.map(p => p.key));
  for (const [key, li] of tiles) if (!keep.has(key)) { li.remove(); tiles.delete(key); }
  const known = new Set(photos.map(p => p.key));
  const added = list.filter(p => !known.has(p.key)); // newest first, so they go on top
  photos = list;
  const grid = $('#grid');
  for (const p of [...added].reverse()) grid.prepend(tile(p));
  for (const p of list) { // thumbnails that appeared later (backfill)
    const img = p.thumb && tiles.get(p.key)?.querySelector('img');
    if (img && img.src.endsWith(p.key)) img.src = thumbUrl(p);
  }
  updateMeta();
  return added.length > 0;
}

async function refresh() {
  const list = await loadManifest();
  if (!list) return false;
  if (!tiles.size && !photos.length) { photos = list; render(); return list.length > 0; }
  return update(list);
}

// Append the next batch when the guest scrolls near the end of what is built.
function setupInfiniteScroll() {
  const sentinel = make('div', { className: 'g-more' });
  sentinel.setAttribute('aria-hidden', 'true');
  $('#grid').after(sentinel);
  const near = () => sentinel.getBoundingClientRect().top < innerHeight + 1200;
  const fill = () => { while (tiles.size < photos.length && near()) showMore(); };
  new IntersectionObserver(entries => { if (entries.some(e => e.isIntersecting)) fill(); },
    { rootMargin: '1200px 0px' }).observe(sentinel);
  addEventListener('resize', fill, { passive: true });
}

/* ---------- upload ---------- */
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic',
  'image/heif': 'heif', 'image/gif': 'gif', 'image/avif': 'avif', 'image/tiff': 'tif' };
const extFor = f => EXT[f.type] || (f.name.match(/\.([a-z0-9]{1,5})$/i)?.[1] || 'jpg').toLowerCase();

/* Built for weak venue Wi-Fi:
   - every photo keeps one S3 key for all its attempts, so a retry can never create a duplicate;
   - an attempt is given up only when no bytes move for STALL_MS (slow but moving is fine);
   - failed attempts are repeated with growing pauses, waiting for the phone to be online;
   - what still fails stays in `unsent` behind the "Gửi lại" button. */
const RETRY_WAITS = [1500, 4000, 10000, 20000]; // pauses between the 5 attempts, ms
const STALL_MS = 45000;
let unsent = [];      // [{ file, key }]
let sending = false;
const pause = ms => new Promise(r => setTimeout(r, ms));

function put(url, headers, file, onProgress) {
  return new Promise((resolve, reject) => { // XHR: fetch has no upload progress
    const x = new XMLHttpRequest();
    let timer;
    const alive = () => { clearTimeout(timer); timer = setTimeout(() => x.abort(), STALL_MS); };
    const fail = msg => () => { clearTimeout(timer); reject(new Error(msg)); };
    x.open('PUT', url);
    Object.entries(headers).forEach(([k, v]) => x.setRequestHeader(k, v));
    x.upload.onprogress = e => { alive(); onProgress(e.loaded); };
    x.onload = () => { clearTimeout(timer); x.status >= 200 && x.status < 300 ? resolve() : reject(Object.assign(new Error(`S3 ${x.status}`), { status: x.status })); };
    x.onerror = fail('network');
    x.onabort = fail('stalled');
    alive();
    x.send(file);
  });
}

async function online() { // resolves when the phone is back online (or after 60 s, to try anyway)
  if (navigator.onLine !== false) return;
  await Promise.race([new Promise(r => addEventListener('online', r, { once: true })), pause(60e3)]);
}

async function uploadOne(item, onProgress) {
  for (let attempt = 0; ; attempt++) {
    try {
      await online();
      const { url, headers } = await signS3({
        method: 'PUT', bucket: C.bucket, region: C.region, key: item.key, credentials: await credentials('guest'),
        headers: { 'content-type': item.file.type || 'application/octet-stream' }
      });
      return await put(url, headers, item.file, onProgress);
    } catch (e) {
      console.warn('upload attempt failed', attempt + 1, e);
      onProgress(0);
      if (e.status === 403) creds = null; // expired credentials: get new ones
      if (attempt >= RETRY_WAITS.length) throw e;
      await pause(RETRY_WAITS[attempt] * (0.75 + Math.random() / 2));
    }
  }
}

// Keep the screen on while sending: a locked phone suspends the page (ignored where unsupported).
let wakeLock = null;
async function keepAwake() {
  try { if (sending && document.visibilityState === 'visible') wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* low battery etc. */ }
  if (!sending) letSleep();
}
function letSleep() { wakeLock?.release().catch(() => {}); wakeLock = null; }

function setSending(on) {
  sending = on;
  $('#file-input').disabled = on;
  $('.g-pick').classList.toggle('busy', on);
  const back = $('.g-back'); // don't invite guests to leave while photos are on their way
  if (back) back.hidden = on;
  $('#retry-btn').hidden = on || !unsent.length;
  $('#retry-btn').textContent = `Gửi lại ${unsent.length} ảnh`;
  if (on) keepAwake(); else letSleep();
}

async function send(items, skipped = 0) {
  unsent = [];
  setSending(true);
  const total = items.reduce((n, i) => n + i.file.size, 0) || 1;
  const sent = new Map();
  const failed = [];
  let done = 0;
  const show = () => {
    const bytes = [...sent.values()].reduce((a, n) => a + n, 0);
    status(navigator.onLine === false
      ? 'Mất kết nối mạng — ảnh sẽ tự gửi tiếp khi có mạng lại.'
      : `Đang gửi ${done}/${items.length} ảnh (${Math.min(99, Math.floor(bytes / total * 100))}%)… Vui lòng giữ trang này mở.`);
  };
  addEventListener('online', show);
  addEventListener('offline', show);
  show();
  const queue = [...items];
  const worker = async () => {
    for (let item; (item = queue.shift());) {
      try {
        await uploadOne(item, n => { sent.set(item, Math.min(n, item.file.size)); show(); });
        sent.set(item, item.file.size);
        done++;
      } catch { failed.push(item); }
      show();
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  removeEventListener('online', show);
  removeEventListener('offline', show);

  unsent = failed;
  setSending(false);
  status([
    done ? `Đã gửi ${done} ảnh — cảm ơn bạn! Ảnh sẽ hiện trong album sau ít giây.` : '',
    failed.length ? `${failed.length} ảnh chưa gửi được. Bạn kiểm tra mạng rồi bấm “Gửi lại” nhé.` : '',
    skipped ? `${skipped} tệp bị bỏ qua (không phải ảnh hoặc quá ${C.maxUploadMb} MB).` : ''
  ].filter(Boolean).join(' '));
  if (done && $('#grid')) pollAfterUpload(photos.length + done);
  if (done && $('#carousel')) [8e3, 20e3].forEach(t => setTimeout(loadCarousel, t)); // show their photo once processed
}

function uploadAll(files) {
  const list = [...files];
  const tooBig = list.filter(f => f.size > maxBytes);
  const ok = list.filter(f => f.size <= maxBytes && (!f.type || f.type.startsWith('image/')));
  if (!list.length || sending) return;
  if (!ok.length) {
    status(tooBig.length ? `Ảnh quá lớn (tối đa ${C.maxUploadMb} MB).` : 'Vui lòng chọn tệp ảnh.');
    return;
  }
  const items = ok.map(file => ({ file, key: `${C.originalPrefix}${crypto.randomUUID()}.${extFor(file)}` }));
  $('#file-input').value = ''; // the same photos can be picked again
  send([...unsent, ...items], list.length - ok.length); // earlier failures go along
}

// Processing takes a few seconds per photo; check more often for a minute.
async function pollAfterUpload(expected) {
  for (let i = 0; i < 20; i++) {
    await new Promise(r => setTimeout(r, 3000));
    await refresh();
    if (photos.length >= expected) return;
  }
}

/* ---------- admin ---------- */
async function removePhoto(p, li, btn) {
  if (!confirm('Xoá ảnh này khỏi album?')) return;
  btn.disabled = true;
  try {
    if (tokenExpiry(idToken) - Date.now() < 60e3) throw new Error('expired');
    const c = await credentials('admin');
    const { url, headers } = await signS3({ method: 'DELETE', bucket: C.bucket, region: C.region, key: p.key, credentials: c });
    const res = await fetch(url, { method: 'DELETE', headers });
    if (!res.ok && res.status !== 204) throw new Error(`S3 ${res.status}`);
    photos = photos.filter(x => x.key !== p.key);
    tiles.delete(p.key);
    li.remove();
    showMore(); // keep the batch full
    updateMeta();
  } catch (e) {
    btn.disabled = false;
    if (e.message === 'expired') { endAdmin(); notice('Phiên quản trị đã hết hạn, vui lòng đăng nhập lại.'); }
    else alert('Không xoá được ảnh, vui lòng thử lại.');
  }
}

function beginAdmin(token) {
  idToken = token;
  sessionStorage.setItem('gallery-admin', token);
  creds = null;
  $('#admin-bar').hidden = false;
  $('#login-btn').hidden = true;
  render();
}
function endAdmin() {
  idToken = null;
  sessionStorage.removeItem('gallery-admin');
  creds = null;
  $('#admin-bar').hidden = true;
  $('#login-btn').hidden = !adminConfigured;
  render();
}

/* ---------- lightbox ---------- */
let lbIndex = 0;
function openLightbox(i) {
  lbIndex = i;
  const d = $('#lightbox');
  d.classList.add('loading');
  $('#lb-img').src = `${cdn}/${photos[i].key}`;
  if (!d.open) d.showModal();
}
const step = n => photos.length && openLightbox((lbIndex + n + photos.length) % photos.length);
function setupLightbox() {
  const d = $('#lightbox');
  showLeaf($('#lb-img'), d);
  $('#lb-close').addEventListener('click', () => d.close());
  $('#lb-prev').addEventListener('click', () => step(-1));
  $('#lb-next').addEventListener('click', () => step(1));
  d.addEventListener('click', e => { if (e.target === d) d.close(); });
  d.addEventListener('keydown', e => { if (e.key === 'ArrowLeft') step(-1); if (e.key === 'ArrowRight') step(1); });
  let x0 = null;
  d.addEventListener('touchstart', e => { x0 = e.touches[0].clientX; }, { passive: true });
  d.addEventListener('touchend', e => {
    if (x0 === null) return;
    const dx = e.changedTouches[0].clientX - x0;
    if (Math.abs(dx) > 50) step(dx < 0 ? 1 : -1);
    x0 = null;
  });
}

/* ---------- carousel (both pages) ----------
   A continuously moving film strip: newest guest photos, or the couple's photos (data-fallback)
   until there are some. The list is repeated to fill wide screens, then doubled; CSS slides the
   track left by exactly half its width in a loop, so the seam is invisible. Pauses on hover /
   while touched; stands still (and becomes swipeable) with prefers-reduced-motion. */
const CAROUSEL_MAX = 12;
const CAROUSEL_MIN = 8;        // fill wide screens even with few photos
const SECONDS_PER_PHOTO = 7;   // speed: higher = slower
let carouselKeys = '';

async function loadCarousel() {
  const box = $('#carousel');
  const list = configured ? await loadManifest() : null;
  const urls = list && list.length
    ? list.slice(0, CAROUSEL_MAX).map(thumbUrl)
    : box.dataset.fallback.trim().split(/\s+/);
  const keys = urls.join('|');
  if (keys === carouselKeys) return; // unchanged: don't restart the motion
  carouselKeys = keys;

  const base = [];
  while (base.length < Math.max(CAROUSEL_MIN, urls.length)) base.push(...urls);
  const track = $('#carousel-track');
  track.replaceChildren(...[...base, ...base].map((src, i) => {
    const li = make('li', { className: 'g-slide' });
    if (i >= urls.length) li.setAttribute('aria-hidden', 'true'); // repeats are decoration
    const img = make('img', { src, alt: '', loading: i < 4 ? 'eager' : 'lazy', decoding: 'async' });
    showLeaf(img, li, img.src.replace('/thumb/', '/')); // no thumbnail -> full photo
    li.appendChild(img);
    return li;
  }));
  track.style.setProperty('--marquee-duration', `${base.length * SECONDS_PER_PHOTO}s`);
}

function setupCarousel() {
  const track = $('#carousel-track');
  const hold = () => track.classList.add('paused');
  const release = () => track.classList.remove('paused');
  track.addEventListener('pointerdown', hold);
  ['pointerup', 'pointercancel', 'pointerleave'].forEach(ev => track.addEventListener(ev, release));
  loadCarousel();
  setInterval(() => { if (document.visibilityState === 'visible') loadCarousel(); }, 30e3);
}

/* ---------- start ----------
   Each part runs only if the page contains it:
     #carousel   newest photos (both pages)
     #grid       full album + lightbox (both pages)
     #upload-box upload button (upload page only)
     #login-btn  admin login / delete (album page only — its URL is the registered login callback) */
const NOT_READY = 'Album đang được chuẩn bị, bạn quay lại sau nhé.';

function initUpload() {
  $('#max-mb').textContent = C.maxUploadMb || 30;
  if (!configured) { $('#upload-box').hidden = true; return; }
  $('#file-input').addEventListener('change', e => uploadAll(e.target.files));
  $('#retry-btn').addEventListener('click', () => send(unsent));
  document.addEventListener('visibilitychange', () => { if (sending) keepAwake(); }); // lock is lost when hidden
  addEventListener('beforeunload', e => { if (sending || unsent.length) e.preventDefault(); });
}

async function initAdmin() {
  if (!adminConfigured) { $('#login-btn').hidden = true; return; }
  $('#login-btn').hidden = false;
  $('#login-btn').addEventListener('click', () => startLogin(loginCfg));
  $('#logout-btn').addEventListener('click', () => { endAdmin(); location.assign(logoutUrl(loginCfg)); });
  try {
    const token = await finishLogin(loginCfg) || sessionStorage.getItem('gallery-admin');
    if (token && tokenExpiry(token) - Date.now() > 60e3) beginAdmin(token);
    else sessionStorage.removeItem('gallery-admin');
  } catch (e) {
    notice(e.message);
  }
}

async function initAlbum() {
  setupLightbox();
  if (!configured) return;
  setupInfiniteScroll();
  await refresh();
  render();
  setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, 30e3);
}

async function init() {
  if (!configured) notice(NOT_READY);
  if ($('#carousel')) setupCarousel();
  if ($('#upload-box')) initUpload();
  if ($('#login-btn')) await initAdmin(); // before the grid renders, so delete buttons appear
  if ($('#grid')) await initAlbum();
}

init();
