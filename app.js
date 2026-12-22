/* =========================================================================
   Aperture — target card log
   Everything lives in this browser (IndexedDB). No account, no server.
   ========================================================================= */

// storage keys keep their original prefix: renaming them would orphan logged cards
const DB_NAME = 'downrange';
const DB_VER = 2;
const MAX_THUMB = 24000;    // chars of the gallery thumbnail data URI
const MAX_PHOTO = 900000;   // chars of the full-size photo data URI

/* On these cards the name is where the black aiming mark begins: on a 7 black
   rings 7-10 are black, on a 6 black rings 6-10 are. `scale` is how much of the
   card the ring stack fills — a small card is the same face, printed much smaller. */
const CARD_TYPES = [
  { id: '7black',  label: '7 black',    blackFrom: 7, scale: 1 },
  { id: '6black',  label: '6 black',    blackFrom: 6, scale: 1 },
  { id: 'small',   label: 'Small card', blackFrom: 7, scale: .26 }
];

const WEAPONS = [
  { id: 'airrifle',  label: 'Air rifle',  sights: [
      { id: 'open', label: 'Open sight' },
      { id: 'peep', label: 'Peep sight' }
  ]},
  { id: 'airpistol', label: 'Air pistol', sights: [] },
  { id: 'firearm',   label: 'Firearms',   sights: [] }
];
const weaponOf = id => WEAPONS.find(w => w.id === id) || null;
const sightOf = (wid, sid) => {
  const w = weaponOf(wid);
  return w ? (w.sights.find(s => s.id === sid) || null) : null;
};
function weaponText(c){
  const w = weaponOf(c.weapon), s = sightOf(c.weapon, c.sight);
  return [w ? w.label : c.weapon, s ? s.label : null].filter(Boolean).join(' · ');
}
const LAST_WEAPON = 'downrange.lastWeapon';
const LAST_SIGHT = 'downrange.lastSight';
const typeOf = id => CARD_TYPES.find(t => t.id === id) || null;
const LAST_TYPE = 'downrange.lastType';

const state = {
  cards: [],
  days: {},            // date -> { went?: bool, hours?: number }
  calMonth: null,      // 'YYYY-MM' currently on screen
  selDay: null,        // the day whose panel is open below the grid
  page: 'calendar',    // calendar | cards | weapons | weapon
  wid: 'ALL',          // weapon page subject
  sight: 'ALL',        // sight within a weapon page
  filter: 'ALL',       // the top-right scope toggle
  profile: null,
  sort: 'desc',
  ready: false
};

/* ---------------- storage : IndexedDB ---------------- */
let idb = null;

function openDB(){
  return new Promise((res, rej) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('cards')) d.createObjectStore('cards', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('photos')) d.createObjectStore('photos', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('days')) d.createObjectStore('days', { keyPath: 'date' });
    };
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}
function tx(store, mode){ return idb.transaction(store, mode).objectStore(store); }
function wrap(req){
  return new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });
}

/* Earlier cards carried a free-text weapon; fold them into the taxonomy once. */
function migrateWeapon(raw){
  const v = String(raw || '').toLowerCase();
  if (weaponOf(v)) return { weapon: v, sight: '' };
  if (v.includes('pistol')) return { weapon: v.includes('air') ? 'airpistol' : 'firearm', sight: '' };
  if (v.includes('firearm') || v.includes('.22') || v.includes('rimfire')) return { weapon: 'firearm', sight: '' };
  return { weapon: 'airrifle', sight: v.includes('peep') ? 'peep' : (v.includes('open') ? 'open' : '') };
}

async function loadAll(){
  state.cards = await wrap(tx('cards', 'readonly').getAll());
  const stale = state.cards.filter(c => !weaponOf(c.weapon));
  for (const c of stale){
    Object.assign(c, migrateWeapon(c.weapon));
    await wrap(tx('cards', 'readwrite').put(c));
  }
  const days = await wrap(tx('days', 'readonly').getAll());
  state.days = {};
  days.forEach(d => { state.days[d.date] = { went: d.went, hours: d.hours }; });
  state.ready = true;
}

const dayRec = iso => state.days[iso] || {};

async function saveDay(date, patch){
  const rec = Object.assign({}, dayRec(date), patch);
  if (rec.went === null || rec.went === undefined) delete rec.went;
  if (!(rec.hours > 0)) delete rec.hours;

  if (rec.went === undefined && rec.hours === undefined){
    await wrap(tx('days', 'readwrite').delete(date));
    delete state.days[date];
  } else {
    await wrap(tx('days', 'readwrite').put(Object.assign({ date }, rec)));
    state.days[date] = rec;
  }
  renderAttend();
  refreshDaySheet();
  if (patch.went === true) pulseSun();
}
async function putCard(card, fullPhoto){
  await wrap(tx('cards', 'readwrite').put(card));
  if (fullPhoto !== undefined){
    if (fullPhoto) await wrap(tx('photos', 'readwrite').put({ id: card.id, data: fullPhoto }));
    else await wrap(tx('photos', 'readwrite').delete(card.id));
  }
  const i = state.cards.findIndex(c => c.id === card.id);
  if (i > -1) state.cards[i] = card; else state.cards.push(card);
  renderAll();
  if (i < 0) pulseSun();
}
async function removeCard(id){
  await wrap(tx('cards', 'readwrite').delete(id));
  await wrap(tx('photos', 'readwrite').delete(id));
  state.cards = state.cards.filter(c => c.id !== id);
  renderAll();
}
async function getPhoto(id){
  const rec = await wrap(tx('photos', 'readonly').get(id));
  return rec ? rec.data : null;
}

function setStatus(t){ document.getElementById('status').textContent = t; }

/* ---------------- helpers ---------------- */
const uid = () => 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2,7);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
const pct = c => (c.maxScore > 0 && c.score != null) ? (c.score / c.maxScore) * 100 : null;
const num = (n, d=1) => Number(n).toFixed(d).replace(/\.0$/,'');
const todayISO = () => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset()*60000).toISOString().slice(0,10); };

const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
function parseDate(iso){ const [y,m,d] = iso.split('-').map(Number); return new Date(y, m-1, d); }
function fmtDate(iso){ const d = parseDate(iso); return d.getDate() + ' ' + MONTHS[d.getMonth()].slice(0,3) + ' ' + d.getFullYear(); }
function fmtShort(iso){ const d = parseDate(iso); return d.getDate() + ' ' + MONTHS[d.getMonth()].slice(0,3); }
const DAYS = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
function fmtLong(iso){
  const d = parseDate(iso);
  if (iso === todayISO()) return 'Today';
  return DAYS[d.getDay()] + ' ' + d.getDate() + ' ' + MONTHS[d.getMonth()] + ' ' + d.getFullYear();
}
function monthKey(iso){ return iso.slice(0,7); }
function monthLabel(k){ const [y,m] = k.split('-'); return MONTHS[Number(m)-1] + ' ' + y; }

function isoOf(d){ return new Date(d.getTime() - d.getTimezoneOffset()*60000).toISOString().slice(0,10); }
function isWeekend(iso){ const g = parseDate(iso).getDay(); return g === 0 || g === 6; }
function shiftMonth(key, by){
  const [y, m] = key.split('-').map(Number);
  const d = new Date(y, m - 1 + by, 1);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}

/* A logged card is proof she was there; an explicit mark covers the rest. */
function dayState(iso){
  if (state.cards.some(c => c.date === iso && matches(c))) return 'card';
  const r = dayRec(iso);
  if (r.went === true) return 'went';
  if (r.went === false) return 'missed';
  return iso > todayISO() ? 'future' : 'none';
}
const hoursOf = iso => dayRec(iso).hours || 0;
function fmtHours(h){
  if (!h) return '';
  const whole = Math.floor(h), mins = Math.round((h - whole) * 60);
  return (whole ? whole + 'h' : '') + (mins ? (whole ? ' ' : '') + mins + 'm' : '');
}

function matches(c){
  const w = scopeWeapon();
  if (w !== 'ALL' && c.weapon !== w) return false;
  const s = scopeSight();
  if (w === 'airrifle' && s !== 'ALL' && (c.sight || '') !== s) return false;
  return true;
}
function visible(){
  const list = state.cards.filter(matches);
  list.sort((a,b) => state.sort === 'desc'
    ? (b.date.localeCompare(a.date) || (b.createdAt||'').localeCompare(a.createdAt||''))
    : (a.date.localeCompare(b.date) || (a.createdAt||'').localeCompare(b.createdAt||'')));
  return list;
}

/* ---------------- target face ---------------- */
/* Ten rings, 1 outermost to 10 in the middle, with the black covering the
   card's own range. The blue ring is the app's own annotation, not something
   printed on the card: where an average shot landed, the score as a fraction
   of max scaled onto the ten rings. */
function targetFace(p, cardTypeId){
  const t = typeOf(cardTypeId);
  const blackFrom = t ? t.blackFrom : 7;
  const R = 46 * (t ? t.scale : 1);
  const rOf = i => R * (11 - i) / 10;          // outer edge of ring i
  const black = rOf(blackFrom);
  const ring = p == null ? 0 : Math.max(1, Math.min(10, Math.round(p / 10)));

  const label = (t ? t.label + ' card' : 'Target card') +
    (ring ? ', average shot in ring ' + ring : '');

  let out = '<svg viewBox="0 0 100 100" role="img" aria-label="' + label + '">';
  out += '<rect width="100" height="100" fill="var(--paper)"/>';
  out += '<circle cx="50" cy="50" r="' + black.toFixed(2) + '" fill="var(--bull)"/>';

  for (let i = 1; i <= 10; i++){
    const on = i === ring;
    // the fill already draws the black's edge, so skip that boundary unless it scored
    if (i === blackFrom && !on) continue;
    const r = rOf(i);
    const inBlack = r < black - 0.01;
    out += '<circle cx="50" cy="50" r="' + r.toFixed(2) + '" fill="none" stroke="' +
      (on ? 'var(--accent)' : (inBlack ? 'var(--paper)' : 'var(--print)')) +
      '" stroke-width="' + (on ? (R * 0.055).toFixed(2) : (R * 0.017).toFixed(2)) + '"/>';
  }
  out += '</svg>';
  return out;
}

/* ---------------- render : weapon rail ---------------- */
/* Three sections, addressed by hash so the browser's back button works:
   #/calendar  #/cards  #/weapons  #/weapons/airrifle  #/weapons/airrifle/peep */
const PAGES = [
  { id: 'calendar', label: 'Calendar', icon: '<rect x="2.5" y="3.5" width="15" height="14" rx="3"/><path d="M2.5 8h15M6.5 2v3M13.5 2v3"/>' },
  { id: 'cards',    label: 'Cards',    icon: '<rect x="2.5" y="2.5" width="6.5" height="6.5" rx="2"/><rect x="11" y="2.5" width="6.5" height="6.5" rx="2"/><rect x="2.5" y="11" width="6.5" height="6.5" rx="2"/><rect x="11" y="11" width="6.5" height="6.5" rx="2"/>' },
  { id: 'weapons',  label: 'Weapons',  icon: '<circle cx="10" cy="10" r="7.5"/><circle cx="10" cy="10" r="3.6"/><circle cx="10" cy="10" r=".6" fill="currentColor"/>' },
  { id: 'you',      label: 'You',      icon: '<circle cx="10" cy="6.8" r="3.3"/><path d="M3.8 17c.6-3.3 3.2-5.2 6.2-5.2s5.6 1.9 6.2 5.2"/>' }
];
const SCOPE_KEY = 'downrange.scope';
const PROFILE_KEY = 'downrange.profile';

const DEFAULT_PROFILE = {
  name: '', username: '', club: '', avatar: null,
  defaultWeapon: '', defaultType: '',
  remindDays: ['SA','SU'], remindTime: '19:00', notify: false,
  theme: 'sunrise', dark: false
};

/* Same six glows as jot; the colours themselves live in style.css. */
const THEMES = [
  { id: 'sunrise', label: 'Sunrise' }, { id: 'peach', label: 'Peach' }, { id: 'berry', label: 'Berry' },
  { id: 'ocean', label: 'Ocean' }, { id: 'matcha', label: 'Matcha' }, { id: 'lilac', label: 'Lilac' }
];
function applyLook(){
  const root = document.documentElement;
  root.dataset.theme = state.profile.theme;
  root.classList.toggle('dark', !!state.profile.dark);
  document.querySelector('meta[name=theme-color]').content =
    getComputedStyle(root).getPropertyValue('--base').trim();
}

const SESSION_KEY = 'downrange.session';
const cfg = () => (window.APERTURE_CONFIG || {});
const authReady = () => !!(cfg().supabaseUrl && cfg().supabaseAnonKey);

let session = null;
function loadSession(){
  try{ session = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null'); }catch(e){ session = null; }
}
function storeSession(s){
  session = s;
  if (s) localStorage.setItem(SESSION_KEY, JSON.stringify(s));
  else localStorage.removeItem(SESSION_KEY);
}
const signedIn = () => !!(session && session.access_token);

async function authFetch(path, body, method){
  const res = await fetch(cfg().supabaseUrl + path, {
    method: method || 'POST',
    headers: { 'Content-Type': 'application/json', apikey: cfg().supabaseAnonKey },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.msg || data.error_description || data.message || 'Something went wrong.');
  return data;
}
/* Six-digit codes rather than magic links: a link opens in Safari and loses
   the home-screen app, a code can be typed straight into it. */
const requestCode = email => authFetch('/auth/v1/otp', { email, create_user: true });
async function verifyCode(email, token){
  const d = await authFetch('/auth/v1/verify', { email, token, type: 'email' });
  storeSession({ access_token: d.access_token, refresh_token: d.refresh_token,
                 expires_at: d.expires_at, email: (d.user && d.user.email) || email,
                 user_id: d.user && d.user.id });
  return session;
}
function signOut(){ storeSession(null); renderYou(); }
function loadProfile(){
  try{ return Object.assign({}, DEFAULT_PROFILE, JSON.parse(localStorage.getItem(PROFILE_KEY) || '{}')); }
  catch(e){ return Object.assign({}, DEFAULT_PROFILE); }
}
function saveProfile(patch){
  state.profile = Object.assign({}, state.profile, patch);
  try{ localStorage.setItem(PROFILE_KEY, JSON.stringify(state.profile)); }catch(e){}
}

function readHash(){
  const parts = (location.hash || '').replace(/^#\/?/, '').split('/').filter(Boolean);
  const head = parts[0];
  if (head === 'weapons' && parts[1] && weaponOf(parts[1])){
    state.page = 'weapon';
    state.wid = parts[1];
    state.sight = (parts[2] && sightOf(state.wid, parts[2])) ? parts[2] : 'ALL';
    return;
  }
  state.page = PAGES.some(p => p.id === head) ? head : 'calendar';
  state.wid = 'ALL';
  state.sight = 'ALL';
}
function go(hash){ if (location.hash !== hash) location.hash = hash; }

const scopeWeapon = () => state.page === 'weapon' ? state.wid : state.filter;
const scopeSight  = () => state.page === 'weapon' ? state.sight : 'ALL';

function renderTabs(){
  const bar = document.getElementById('tabbar');
  const here = state.page === 'weapon' ? 'weapons' : state.page;
  const p = state.profile;
  const n = {
    calendar: new Date().getDate(),
    cards: state.cards.length,
    weapons: new Set(state.cards.map(c => c.weapon)).size,
    you: (p.name || p.username || 'A').trim().slice(0,1).toUpperCase()
  };
  bar.innerHTML = PAGES.map(p =>
    '<a class="tabitem" href="#/' + p.id + '" aria-label="' + p.label + '"' + (here === p.id ? ' aria-current="page"' : '') + '>' +
      '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' + p.icon + '</svg>' +
      '<span class="n">' + esc(n[p.id]) + '</span>' +
      '<span class="l">' + p.label + '</span><span class="d"></span></a>').join('');
}

/* The scope toggle only makes sense where cards are shown in bulk. */
function renderScope(){
  const btn = document.getElementById('btn-scope');
  const on = state.page === 'calendar' || state.page === 'cards';
  btn.hidden = !on;
  document.getElementById('btn-add').hidden = state.page === 'you';
  if (!on) return;
  const w = weaponOf(state.filter);
  document.getElementById('scope-label').textContent = w ? w.label : 'All weapons';
}

function openScope(){
  const opts = [{ id: 'ALL', label: 'All weapons' }].concat(WEAPONS);
  openModal(
    '<div class="sheet-head"><h2>Show</h2>' + closeIcon + '</div>' +
    '<div class="sheet-body"><div class="optlist">' + opts.map(o =>
      '<button class="opt" data-w="' + o.id + '"' + (state.filter === o.id ? ' aria-current="true"' : '') + '>' +
        '<span>' + esc(o.label) + '</span>' +
        '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m3 8.5 3.5 3.5L13 5"/></svg>' +
      '</button>').join('') + '</div></div>'
  );
  document.querySelectorAll('.opt').forEach(b => b.addEventListener('click', () => {
    state.filter = b.dataset.w;
    localStorage.setItem(SCOPE_KEY, state.filter);
    closeModal();
    renderAll();
  }));
}

const WEEKDAY_CODES = [
  { id: 'MO', label: 'Mon' }, { id: 'TU', label: 'Tue' }, { id: 'WE', label: 'Wed' },
  { id: 'TH', label: 'Thu' }, { id: 'FR', label: 'Fri' }, { id: 'SA', label: 'Sat' }, { id: 'SU', label: 'Sun' }
];

const ICONS = {
  name:  '<path d="M10 10.4a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4Z"/><path d="M4.2 16.6c.5-2.8 2.9-4.4 5.8-4.4s5.3 1.6 5.8 4.4"/>',
  at:    '<circle cx="10" cy="10" r="3.1"/><path d="M13.1 10v1.4a2.2 2.2 0 0 0 4.4 0V10a7.5 7.5 0 1 0-3 6"/>',
  pin:   '<path d="M10 17.5s5.5-4.6 5.5-8.6a5.5 5.5 0 0 0-11 0c0 4 5.5 8.6 5.5 8.6Z"/><circle cx="10" cy="8.9" r="2.1"/>',
  target:'<circle cx="10" cy="10" r="7"/><circle cx="10" cy="10" r="3.2"/><circle cx="10" cy="10" r=".6" fill="currentColor"/>',
  card:  '<rect x="2.8" y="4.5" width="14.4" height="11" rx="2.4"/><path d="M2.8 8.4h14.4"/>',
  bell:  '<path d="M6 8.6a4 4 0 0 1 8 0c0 3.5 1.4 4.6 1.4 4.6H4.6S6 12.1 6 8.6Z"/><path d="M8.6 16a1.6 1.6 0 0 0 2.8 0"/>',
  moon:  '<path d="M16.4 11.9A6.9 6.9 0 0 1 8.1 3.6a6.9 6.9 0 1 0 8.3 8.3Z"/>',
  clock: '<circle cx="10" cy="10" r="7.2"/><path d="M10 5.8V10l2.8 1.7"/>',
  cal:   '<rect x="3" y="4.4" width="14" height="12.2" rx="2.4"/><path d="M3 8.2h14M7 2.8v3M13 2.8v3"/>',
  down:  '<path d="M10 3.4v8.4m0 0 3.1-3.1M10 11.8 6.9 8.7"/><path d="M3.6 13.6v1.8a1.6 1.6 0 0 0 1.6 1.6h9.6a1.6 1.6 0 0 0 1.6-1.6v-1.8"/>',
  up:    '<path d="M10 12.2V3.8m0 0L6.9 6.9M10 3.8l3.1 3.1"/><path d="M3.6 13.6v1.8a1.6 1.6 0 0 0 1.6 1.6h9.6a1.6 1.6 0 0 0 1.6-1.6v-1.8"/>',
  sheet: '<rect x="4" y="2.8" width="12" height="14.4" rx="2.2"/><path d="M7 7h6M7 10h6M7 13h3.5"/>',
  shield:'<path d="M10 2.6 3.6 5.4v4.2c0 3.9 2.7 6.6 6.4 7.7 3.7-1.1 6.4-3.8 6.4-7.7V5.4Z"/><path d="M7.6 9.9 9.4 11.8l3.2-3.5"/>',
  out:   '<path d="M12.4 6V4.6a1.8 1.8 0 0 0-1.8-1.8H5.4a1.8 1.8 0 0 0-1.8 1.8v10.8a1.8 1.8 0 0 0 1.8 1.8h5.2a1.8 1.8 0 0 0 1.8-1.8V14"/><path d="M8.6 10h8.2m0 0-2.6-2.6M16.8 10l-2.6 2.6"/>',
  info:  '<circle cx="10" cy="10" r="7.2"/><path d="M10 9v4.4M10 6.6v.1"/>'
};
const chev = '<svg class="li-chev" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="m8 5 5 5-5 5"/></svg>';

function icon(k){
  return '<span class="li-ico">' +
    '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" ' +
    'stroke-linecap="round" stroke-linejoin="round">' + ICONS[k] + '</svg></span>';
}

function row(opts){
  const tag = opts.tap ? 'button' : 'div';
  return '<' + tag + ' class="li' + (opts.danger ? ' danger' : '') + '"' +
    (opts.id ? ' id="' + opts.id + '"' : '') + '>' +
    icon(opts.icon) +
    '<span class="li-l">' + esc(opts.label) + '</span>' +
    (opts.value !== undefined ? '<span class="li-v">' + esc(opts.value) + '</span>' : '') +
    (opts.control || '') +
    (opts.tap ? chev : '') +
    '</' + tag + '>';
}
function list(rows, title){
  return (title ? '<h3 class="lgroup">' + esc(title) + '</h3>' : '') +
    '<div class="list">' + rows + '</div>';
}

function renderYou(){
  const el = document.getElementById('you');
  if (state.page !== 'you'){ el.innerHTML = ''; return; }
  const p = state.profile;

  const totalHours = Object.values(state.days).reduce((t, r) => t + (r.hours || 0), 0);
  const sessions = new Set(state.cards.map(c => c.date));
  Object.entries(state.days).forEach(([iso, r]) => { if (r.went) sessions.add(iso); });

  const initial = (p.name || p.username || 'A').trim().slice(0,1).toUpperCase();
  const wDef = weaponOf(p.defaultWeapon);
  const tDef = typeOf(p.defaultType);
  const dayNames = WEEKDAY_CODES.filter(d => p.remindDays.includes(d.id)).map(d => d.label);

  el.innerHTML = '<div class="youcols"><div>' +
    '<div class="profcard">' +
      '<button class="pfp" id="pfp-btn" aria-label="Change your photo">' +
        (p.avatar ? '<img src="' + p.avatar + '" alt="">' : '<span>' + esc(initial) + '</span>') +
        '<span class="pfp-edit"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M11.2 2.8a1.7 1.7 0 0 1 2.4 2.4L5.9 12.9l-3.1.7.7-3.1Z"/></svg></span>' +
        '<input type="file" id="pfp-file" accept="image/*" hidden>' +
      '</button>' +
      '<button class="prof-open" id="edit-prof">' +
        '<span class="prof-id">' +
          '<h2>' + esc(p.name || 'Add your name') + '</h2>' +
          '<span class="handle">' +
            (p.username ? '@' + esc(p.username) : (signedIn() ? esc(session.email) : 'Add a username')) +
            (p.club ? ' \u00b7 ' + esc(p.club) : '') + '</span>' +
        '</span>' + chev +
      '</button>' +
    '</div>' +

    '<div class="statstrip">' +
      statcell(sessions.size, sessions.size === 1 ? 'session' : 'sessions') +
      statcell(fmtHours(totalHours) || '0h', 'trained') +
      statcell(state.cards.length, state.cards.length === 1 ? 'card' : 'cards') +
    '</div>' +

    '<h3 class="lgroup">Look</h3>' +
    '<div class="swatches" role="group" aria-label="Glow colour">' + THEMES.map(t =>
      '<button class="swatch" data-theme="' + t.id + '" title="' + t.label + '" aria-label="' + t.label +
      '" aria-pressed="' + (p.theme === t.id) + '"></button>').join('') + '</div>' +
    '<div class="list">' + row({ icon:'moon', label:'Dark mode',
      control:'<label class="sw"><input type="checkbox" id="p-dark" aria-label="Dark mode"' + (p.dark ? ' checked' : '') + '><i></i></label>' }) + '</div>' +

    list(
      row({ icon:'target', label:'Weapon', value: wDef ? wDef.label : 'Ask each time', tap:1, id:'r-wdef' }) +
      row({ icon:'card',   label:'Card',   value: tDef ? tDef.label : 'Ask each time', tap:1, id:'r-tdef' }),
      'New card defaults') +

    '</div><div>' +

    list(
      row({ icon:'bell',  label:'Days', value: dayNames.length ? dayNames.join(', ') : 'None', tap:1, id:'r-days' }) +
      row({ icon:'clock', label:'Time', control:'<input class="li-time" id="p-time" type="time" value="' + esc(p.remindTime) + '">' }) +
      row({ icon:'cal',   label:'Add to my calendar', tap:1, id:'p-ics' }) +
      row({ icon:'clock', label:'Notify while open',
            control:'<label class="sw"><input type="checkbox" id="p-notify" aria-label="Notify while open"' + (p.notify ? ' checked' : '') + '><i></i></label>' }),
      'Reminders') +
    '<p class="lnote" id="p-notify-note">Apple Calendar keeps reminding you even when the app is closed.</p>' +

    list(
      row({ icon:'sheet', label:'Export CSV',        tap:1, id:'y-csv' }) +
      row({ icon:'down',  label:'Download backup',   tap:1, id:'y-json' }) +
      row({ icon:'up',    label:'Restore from backup', tap:1, id:'y-restore-row' }),
      'Your data') +
    '<p class="lnote" id="y-restore-note">' + (signedIn()
      ? 'Signed in, so your log is kept in your account too.'
      : 'Everything lives in this browser on this device.') + '</p>' +
    '<input type="file" id="y-restore" accept="application/json,.json" hidden>' +

    list(accountRows(), 'Account') +
    list(row({ icon:'info', label:'Aperture', value:'Version 1.0' }), 'About') +
    '</div></div>';

  wireYou();
  animateNumbers(el);
}

function statcell(value, label){
  const n = typeof value === 'number' ? ' data-count="' + value + '"' : '';
  return '<div class="statcell"><b' + n + '>' + (n ? 0 : value) + '</b><span>' + esc(label) + '</span></div>';
}

/* A number that changes should be seen changing. Runs on the same spring
   the layout uses, and is skipped entirely under reduced motion. */
function animateNumbers(root){
  const slow = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  (root || document).querySelectorAll('[data-count]').forEach(el => {
    const to = Number(el.dataset.count);
    if (!Number.isFinite(to)) return;
    if (slow || to === 0){ el.textContent = to; return; }
    const dur = 520, t0 = performance.now();
    const step = now => {
      const p = Math.min(1, (now - t0) / dur);
      const eased = 1 - Math.pow(1 - p, 3);
      el.textContent = Math.round(to * eased);
      if (p < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

function accountRows(){
  if (!authReady()){
    return '<div class="li acct-off">' + icon('shield') +
      '<span class="li-l">No account yet<small>This log lives on this device only.</small></span></div>';
  }
  if (signedIn()){
    return row({ icon:'name', label:'Signed in', value: session.email || '' }) +
           row({ icon:'out', label:'Sign out', tap:1, id:'a-out', danger:1 });
  }
  return row({ icon:'shield', label:'Sign in with email', tap:1, id:'a-in' });
}

function group(title, inner){
  return '<section class="group"><h3>' + esc(title) + '</h3><div class="gbody">' + inner + '</div></section>';
}
function field(label, control){
  return '<div class="gfield"><label>' + esc(label) + '</label>' + control + '</div>';
}

function wireYou(){
  const p = () => state.profile;

  const pfp = document.getElementById('pfp-file');
  document.getElementById('pfp-btn').addEventListener('click', () => pfp.click());
  pfp.addEventListener('change', async e => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    try{ saveProfile({ avatar: await compress(f, 320, .82, 60000) }); renderYou(); }
    catch(err){ /* an unreadable image simply leaves the avatar as it was */ }
  });

  document.getElementById('edit-prof').addEventListener('click', () => openProfileEditor());

  document.querySelectorAll('.swatch').forEach(b => b.addEventListener('click', () => {
    saveProfile({ theme: b.dataset.theme });
    applyLook();
    document.querySelectorAll('.swatch').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
  }));
  document.getElementById('p-dark').addEventListener('change', e => {
    saveProfile({ dark: e.target.checked });
    applyLook();
  });

  const out = document.getElementById('a-out');
  if (out) out.addEventListener('click', signOut);
  const inb = document.getElementById('a-in');
  if (inb) inb.addEventListener('click', openSignIn);

  document.getElementById('r-wdef').addEventListener('click', () => openPicker({
    title: 'Default weapon',
    options: [{ id:'', label:'Ask each time' }].concat(WEAPONS),
    current: p().defaultWeapon || '',
    onPick: v => { saveProfile({ defaultWeapon: v }); renderYou(); }
  }));
  document.getElementById('r-tdef').addEventListener('click', () => openPicker({
    title: 'Default card',
    options: [{ id:'', label:'Ask each time' }].concat(CARD_TYPES),
    current: p().defaultType || '',
    onPick: v => { saveProfile({ defaultType: v }); renderYou(); }
  }));
  document.getElementById('r-days').addEventListener('click', openDaysPicker);

  const time = document.getElementById('p-time');
  time.addEventListener('change', () => saveProfile({ remindTime: time.value || '19:00' }));
  time.addEventListener('click', e => e.stopPropagation());

  document.getElementById('p-ics').addEventListener('click', downloadReminder);

  const note = document.getElementById('p-notify-note');
  const chk = document.getElementById('p-notify');
  if (!('Notification' in window)){
    chk.disabled = true;
    note.textContent = 'This browser cannot show notifications.';
  } else if (Notification.permission === 'denied'){
    chk.disabled = true; chk.checked = false;
    note.textContent = 'Notifications are blocked for this site in your browser settings.';
  } else {
    chk.addEventListener('change', async () => {
      if (!chk.checked){ saveProfile({ notify: false }); return; }
      const res = await Notification.requestPermission();
      if (res === 'granted'){ saveProfile({ notify: true }); }
      else { chk.checked = false; saveProfile({ notify: false }); note.textContent = 'Permission was not granted.'; }
    });
  }

  document.getElementById('y-csv').addEventListener('click', exportCSV);
  document.getElementById('y-json').addEventListener('click', backupJSON);
  const file = document.getElementById('y-restore');
  document.getElementById('y-restore-row').addEventListener('click', () => file.click());
  file.addEventListener('change', async e => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    const rn = document.getElementById('y-restore-note');
    rn.textContent = 'Restoring…';
    try{
      const n = await restoreJSON(f);
      rn.textContent = n ? 'Restored ' + n + ' card' + (n > 1 ? 's' : '') + '.' : 'Nothing new to restore.';
      renderYou();
    }catch(ex){ rn.textContent = ex.message; }
  });
}

/* One sheet shape for every single-choice setting. */
function openPicker({ title, options, current, onPick }){
  openModal(
    '<div class="sheet-head"><h2>' + esc(title) + '</h2>' + closeIcon + '</div>' +
    '<div class="sheet-body"><div class="optlist">' + options.map(o =>
      '<button class="opt" data-v="' + esc(o.id) + '"' + (current === o.id ? ' aria-current="true"' : '') + '>' +
        '<span>' + esc(o.label) + '</span>' +
        '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m3 8.5 3.5 3.5L13 5"/></svg>' +
      '</button>').join('') + '</div></div>'
  );
  document.querySelectorAll('.opt').forEach(b => b.addEventListener('click', () => {
    closeModal();
    onPick(b.dataset.v);
  }));
}

function openDaysPicker(){
  const draw = () => {
    const days = state.profile.remindDays;
    openModal(
      '<div class="sheet-head"><h2>Remind me on</h2>' + closeIcon + '</div>' +
      '<div class="sheet-body"><div class="optlist" id="d-list">' + WEEKDAY_CODES.map(d =>
        '<button class="opt" data-d="' + d.id + '"' + (days.includes(d.id) ? ' aria-current="true"' : '') + '>' +
          '<span>' + esc(d.label) + '</span>' +
          '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m3 8.5 3.5 3.5L13 5"/></svg>' +
        '</button>').join('') + '</div></div>' +
      '<div class="sheet-foot"><button class="btn btn-primary" data-close>Done</button></div>'
    );
    document.querySelectorAll('#d-list .opt').forEach(b => b.addEventListener('click', () => {
      const cur = state.profile.remindDays;
      saveProfile({ remindDays: cur.includes(b.dataset.d) ? cur.filter(x => x !== b.dataset.d) : cur.concat(b.dataset.d) });
      draw();
      renderYou();
    }));
  };
  draw();
}

const USERNAME_RE = /^[a-z0-9_]{3,20}$/;

function openProfileEditor(focus){
  const p = state.profile;
  openModal(
    '<div class="sheet-head"><h2>Edit profile</h2>' + closeIcon + '</div>' +
    '<div class="sheet-body"><div class="fields">' +
      '<div class="f full"><label for="e-name">Name</label>' +
        '<input id="e-name" type="text" placeholder="Your name" value="' + esc(p.name) + '"></div>' +
      '<div class="f full"><label for="e-user">Username</label>' +
        '<div class="handlefield"><span>@</span>' +
        '<input id="e-user" type="text" autocapitalize="none" autocomplete="off" spellcheck="false" ' +
        'placeholder="deadeye" value="' + esc(p.username) + '"></div>' +
        '<span class="note">Letters, numbers and underscores. 3 to 20 characters.</span></div>' +
      '<div class="f full"><label for="e-club">Club or range</label>' +
        '<input id="e-club" type="text" placeholder="Where you shoot" value="' + esc(p.club) + '"></div>' +
    '</div><div class="err" id="e-err"></div></div>' +
    '<div class="sheet-foot">' +
      (p.avatar ? '<button class="btn btn-danger" id="e-rmphoto" style="margin-right:auto">Remove photo</button>' : '') +
      '<button class="btn" data-close>Cancel</button>' +
      '<button class="btn btn-primary" id="e-save">Save</button></div>'
  );
  const target = { name: 'e-name', user: 'e-user', club: 'e-club' }[focus];
  if (target){ const f = document.getElementById(target); if (f) f.focus(); }

  const rm = document.getElementById('e-rmphoto');
  if (rm) rm.addEventListener('click', () => { saveProfile({ avatar: null }); closeModal(); renderYou(); });

  document.getElementById('e-save').addEventListener('click', () => {
    const err = document.getElementById('e-err');
    const username = document.getElementById('e-user').value.trim().toLowerCase();
    if (username && !USERNAME_RE.test(username))
      return err.textContent = 'Usernames use letters, numbers and underscores, 3 to 20 characters.';
    saveProfile({
      name: document.getElementById('e-name').value.trim(),
      username,
      club: document.getElementById('e-club').value.trim()
    });
    closeModal();
    renderYou();
    renderTabs();
    renderNav();
  });
}

function openSignIn(){
  let stage = 'email', email = '';
  const draw = () => {
    openModal(
      '<div class="sheet-head"><h2>' + (stage === 'email' ? 'Sign in' : 'Check your email') + '</h2>' + closeIcon + '</div>' +
      '<div class="sheet-body"><div class="fields">' +
        (stage === 'email'
          ? '<div class="f full"><label for="s-email">Email</label>' +
            '<input id="s-email" type="email" autocapitalize="none" autocomplete="email" ' +
            'placeholder="you@example.com" value="' + esc(email) + '"></div>' +
            '<p class="gnote" style="grid-column:1/-1">We send a six-digit code. No password to remember.</p>'
          : '<div class="f full"><label for="s-code">Six-digit code</label>' +
            '<input id="s-code" type="text" inputmode="numeric" autocomplete="one-time-code" ' +
            'maxlength="6" placeholder="123456"></div>' +
            '<p class="gnote" style="grid-column:1/-1">Sent to ' + esc(email) + '.</p>') +
      '</div><div class="err" id="s-err"></div></div>' +
      '<div class="sheet-foot">' +
        (stage === 'code' ? '<button class="btn" id="s-back" style="margin-right:auto">Back</button>' : '') +
        '<button class="btn" data-close>Cancel</button>' +
        '<button class="btn btn-primary" id="s-go">' + (stage === 'email' ? 'Send code' : 'Sign in') + '</button></div>'
    );
    const err = document.getElementById('s-err');
    const go = document.getElementById('s-go');
    const back = document.getElementById('s-back');
    if (back) back.addEventListener('click', () => { stage = 'email'; draw(); });

    go.addEventListener('click', async () => {
      err.textContent = '';
      go.disabled = true;
      const original = go.textContent;
      go.textContent = stage === 'email' ? 'Sending…' : 'Checking…';
      try{
        if (stage === 'email'){
          email = document.getElementById('s-email').value.trim();
          if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('That does not look like an email address.');
          await requestCode(email);
          stage = 'code';
          draw();
          return;
        }
        const code = document.getElementById('s-code').value.trim();
        if (!/^\d{6}$/.test(code)) throw new Error('The code is six digits.');
        await verifyCode(email, code);
        closeModal();
        renderYou();
      }catch(ex){
        go.disabled = false; go.textContent = original;
        err.textContent = ex.message;
      }
    });
  };
  draw();
}

/* A weekly VEVENT with an alarm. Floating local time, so it fires at 7pm
   wherever she is, and Apple Calendar owns the actual reminding. */
function downloadReminder(){
  const p = state.profile;
  const days = p.remindDays.length ? p.remindDays : ['SA','SU'];
  const [hh, mm] = (p.remindTime || '19:00').split(':').map(Number);

  const idx = { MO:1, TU:2, WE:3, TH:4, FR:5, SA:6, SU:0 };
  const today = parseDate(todayISO());
  let start = null;
  for (let i = 0; i < 14 && !start; i++){
    const d = new Date(today); d.setDate(today.getDate() + i);
    if (days.some(code => idx[code] === d.getDay())) start = d;
  }
  const p2 = n => String(n).padStart(2, '0');
  const stamp = d => d.getFullYear() + p2(d.getMonth()+1) + p2(d.getDate()) + 'T' + p2(hh) + p2(mm) + '00';

  const ics = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Aperture//Range log//EN', 'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT',
    'UID:aperture-log-' + start.getTime() + '@downrange.local',
    'DTSTAMP:' + stamp(start),
    'DTSTART:' + stamp(start),
    'DURATION:PT15M',
    'RRULE:FREQ=WEEKLY;BYDAY=' + days.join(','),
    'SUMMARY:Log your range cards',
    "DESCRIPTION:Open Aperture and log today's cards and session hours.",
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:PT0M', 'DESCRIPTION:Log your range cards', 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR'
  ].join('\r\n');

  download('aperture-reminder.ics', ics, 'text/calendar');
}

/* Only ever fires with the app open — the settings page says so plainly. */
function maybeNudge(){
  const p = state.profile;
  if (!p.notify || !('Notification' in window) || Notification.permission !== 'granted') return;
  const iso = todayISO();
  const codes = ['SU','MO','TU','WE','TH','FR','SA'];
  if (!p.remindDays.includes(codes[parseDate(iso).getDay()])) return;
  if (localStorage.getItem('downrange.nudged') === iso) return;
  const now = new Date();
  const [hh, mm] = (p.remindTime || '19:00').split(':').map(Number);
  if (now.getHours() * 60 + now.getMinutes() < hh * 60 + mm) return;
  if (state.cards.some(c => c.date === iso)) return;
  try{
    new Notification('Log your range cards', { body: 'Nothing logged for today yet.', tag: 'downrange-' + iso });
    localStorage.setItem('downrange.nudged', iso);
  }catch(e){}
}

/* Weekend days so far in a month, and how many of them she went. */
function monthTally(key){
  const [y, m] = key.split('-').map(Number);
  const last = new Date(y, m, 0).getDate();
  let weekend = 0, been = 0, hours = 0;
  for (let d = 1; d <= last; d++){
    const iso = key + '-' + String(d).padStart(2, '0');
    hours += hoursOf(iso);
    if (!isWeekend(iso) || iso > todayISO()) continue;
    weekend++;
    const s = dayState(iso);
    if (s === 'went' || s === 'card') been++;
  }
  return { weekend, been, hours };
}
function averageOf(cards){
  const scored = cards.filter(c => pct(c) !== null);
  return scored.length ? scored.reduce((t, c) => t + pct(c), 0) / scored.length : null;
}

/* The header sun and the comb meter show one number per page: weekends
   attended on the calendar, average accuracy wherever cards are listed. */
function renderGlow(){
  const cal = state.page === 'calendar';
  let value = null, label = '';
  if (cal || state.page === 'you'){
    const t = monthTally((cal && state.calMonth) || todayISO().slice(0, 7));
    if (t.weekend) value = t.been / t.weekend * 100;
    if (value !== null) label = Math.round(value) + '%';
  } else {
    value = averageOf(state.page === 'weapons' ? state.cards : state.cards.filter(matches));
    if (value !== null) label = num(value, 1) + '% average';
  }
  const metered = cal || (value !== null && (state.page === 'cards' || state.page === 'weapon'));
  document.documentElement.style.setProperty('--p', ((value || 0) / 100).toFixed(3));
  document.getElementById('page-sub').textContent = pageSub();
  document.getElementById('page-pct').textContent = metered ? label : '';
  document.getElementById('comb').hidden = !metered;
  document.getElementById('comb-fill').style.width = (value || 0) + '%';
}
function pulseSun(){
  const sun = document.getElementById('sun');
  sun.classList.remove('pulse');
  void sun.offsetWidth;
  sun.classList.add('pulse');
}

/* One meta line under every page title, so the pages share a skeleton. */
function pageSub(){
  const shown = state.cards.filter(matches);
  const days = new Set(shown.map(c => c.date));
  const n = shown.length;

  if (state.page === 'calendar'){
    const t = monthTally(state.calMonth || todayISO().slice(0, 7));
    if (!t.weekend) return 'Tap a date to log a session';
    return t.been + ' of ' + t.weekend + ' weekend days' + (t.hours ? ' · ' + fmtHours(t.hours) : '');
  }
  if (state.page === 'cards')
    return n ? n + (n === 1 ? ' card' : ' cards') + ' · ' + days.size + (days.size === 1 ? ' day' : ' days') : 'Nothing logged yet';
  if (state.page === 'weapons'){
    const used = WEAPONS.filter(w => state.cards.some(c => c.weapon === w.id)).length;
    return used ? used + (used === 1 ? ' weapon in use' : ' weapons in use') : 'Pick one to see how it is going';
  }
  if (state.page === 'weapon'){
    const scored = shown.filter(c => pct(c) !== null);
    return n ? n + (n === 1 ? ' card' : ' cards') +
      (scored.length ? ' · best ' + num(Math.max.apply(null, scored.map(pct)), 1) + '%' : '') : 'No cards yet';
  }
  return state.profile && state.profile.club ? state.profile.club : 'Profile and settings';
}

function renderNav(){
  const nav = document.getElementById('nav');
  const back = document.getElementById('nav-back');
  const heading = document.getElementById('page-heading');

  const titles = { calendar: 'Calendar', cards: 'Cards', weapons: 'Weapons', you: 'You' };
  const h = new Date().getHours();
  const first = (state.profile.name || '').trim().split(/\s+/)[0];
  document.getElementById('hello').textContent =
    (h < 12 ? 'Morning' : h < 17 ? 'Afternoon' : 'Evening') + (first ? ', ' + first : '');
  const now = new Date();
  document.getElementById('sky-date').textContent =
    DAYS[now.getDay()].slice(0,3) + ' ' + now.getDate() + ' ' + MONTHS[now.getMonth()].slice(0,3);
  document.getElementById('hello-wrap').hidden = state.page === 'weapon';
  renderGlow();

  if (state.page !== 'weapon'){
    back.hidden = true;
    heading.textContent = titles[state.page] || 'Calendar';
    nav.innerHTML = '';
    return;
  }

  const w = weaponOf(state.wid);
  heading.textContent = w.label;
  back.hidden = false;
  document.getElementById('back-label').textContent = 'Weapons';

  let html = '';
  if (w.sights.length){
    const count = sid => state.cards.filter(c => c.weapon === w.id &&
      (sid === 'ALL' || (c.sight || '') === sid)).length;
    const chips = [{ id: 'ALL', label: 'Both sights' }].concat(w.sights);
    html += '<div class="rail rail-sub" role="tablist" aria-label="Sight">' + chips.map(s =>
      '<button class="tab" data-s="' + s.id + '" aria-selected="' + (state.sight === s.id) + '">' +
      esc(s.label) + ' <span class="n">' + count(s.id) + '</span></button>').join('') + '</div>';
  }
  nav.innerHTML = html;
  nav.querySelectorAll('button[data-s]').forEach(b => b.addEventListener('click', () =>
    go('#/weapons/' + state.wid + (b.dataset.s === 'ALL' ? '' : '/' + b.dataset.s))));
}

/* The all-weapons page is where you pick a family to go into. */
function renderWeapons(){
  const el = document.getElementById('weapons');
  if (state.page !== 'weapons'){ el.innerHTML = ''; return; }

  el.innerHTML = '<div class="wlist">' + WEAPONS.map(w => {
    const mine = state.cards.filter(c => c.weapon === w.id);
    const scored = mine.filter(c => pct(c) !== null);
    const best = scored.length ? Math.max(...scored.map(pct)) : null;
    const line = !mine.length ? 'No cards yet'
      : mine.length + ' card' + (mine.length > 1 ? 's' : '') +
        (best === null ? '' : ' · best ' + num(best,1) + '%');
    const face = mine.length ? targetFace(best, (mine[mine.length-1] || {}).cardType) : targetFace(null, 'small');
    return '<button class="wrow" data-w="' + w.id + '">' +
      '<span class="wface">' + face + '</span>' +
      '<span class="wmeta"><b>' + esc(w.label) + '</b><small>' + esc(line) + '</small></span>' +
      '<svg class="chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m6 3 5 5-5 5"/></svg>' +
      '</button>';
  }).join('') + '</div>';

  el.querySelectorAll('.wrow').forEach(b => b.addEventListener('click', () => go('#/weapons/' + b.dataset.w)));
}

/* ---------------- render : stats + chart ---------------- */
function renderDash(){
  const dash = document.getElementById('dash');
  const list = state.cards.filter(matches);
  if (!list.length){ dash.innerHTML = ''; return; }

  const byDate = list.slice().sort((a,b) => a.date.localeCompare(b.date));
  const scored = byDate.filter(c => pct(c) !== null);   // only these have a percentage

  const shots = list.reduce((s,c) => s + (c.shots || 0), 0);
  const withShots = list.filter(c => c.shots > 0).length;
  const points = list.reduce((s,c) => s + (c.score || 0), 0);
  const withScore = list.filter(c => c.score != null).length;

  let bestVal = '—', bestExtra = '<span class="chip">no possible score yet</span>';
  let avgVal = '—', trend = '<span class="chip">no possible score yet</span>';

  if (scored.length){
    const best = scored.reduce((b,c) => pct(c) > pct(b) ? c : b, scored[0]);
    bestVal = num(pct(best),1) + '<small>%</small>';
    bestExtra = '<span class="chip">' + esc(fmtShort(best.date)) + ' · ' + num(best.score,1) + '/' + num(best.maxScore,0) + '</span>';

    avgVal = num(scored.reduce((s,c) => s + pct(c), 0) / scored.length, 1) + '<small>%</small>';

    const recent = scored.slice(-5);
    const prior = scored.slice(-10, -5);
    const rAvg = recent.reduce((s,c) => s + pct(c), 0) / recent.length;
    const pAvg = prior.length ? prior.reduce((s,c) => s + pct(c), 0) / prior.length : null;
    if (pAvg === null){
      trend = '<span class="chip">needs more cards</span>';
    } else {
      const delta = rAvg - pAvg;
      const cls = delta > 0.5 ? 'up' : delta < -0.5 ? 'down' : 'flat';
      trend = '<span class="chip ' + cls + '">' + (delta > 0 ? '+' : '') + num(delta,1) + ' pts vs prev 5</span>';
    }
  }

  dash.innerHTML =
    '<div class="stats">' +
      stat('Cards logged', list.length) +
      stat('Shots taken', withShots ? shots : '—',
           withShots && withShots < list.length ? '<span class="chip">from ' + withShots + ' of ' + list.length + ' cards</span>' : '') +
      stat('Points scored', withScore ? num(points, points % 1 ? 1 : 0) : '—',
           withScore && withScore < list.length ? '<span class="chip">from ' + withScore + ' of ' + list.length + ' cards</span>' : '') +
      stat('Best card', bestVal, bestExtra) +
      stat('Average', avgVal, trend) +
    '</div>' +
    (scored.length >= 2 ? chartPanel() : '');

  if (scored.length >= 2) drawChart(scored);
}
function stat(lab, val, extra){
  return '<div class="stat"><div class="lab">' + lab + '</div><div class="val">' + val + '</div>' + (extra || '') + '</div>';
}
function chartPanel(){
  return '<div class="panel">' +
    '<div class="panel-head"><h2>Accuracy over time</h2>' +
    '<span class="hint">Each card as a percentage of its possible score</span></div>' +
    '<div class="chart-box"><canvas id="chart"></canvas><div class="tip" id="tip"></div></div>' +
  '</div>';
}

/* single-series line + area, recessive grid, emphasised endpoint, crosshair tooltip */
let chartPts = [];
function drawChart(byDate){
  const cv = document.getElementById('chart');
  if (!cv) return;
  const box = cv.parentElement;
  const dpr = window.devicePixelRatio || 1;
  const W = box.clientWidth, H = box.clientHeight;
  if (!W || !H) return;
  cv.width = W * dpr; cv.height = H * dpr;
  const g = cv.getContext('2d');
  g.setTransform(dpr,0,0,dpr,0,0);
  g.clearRect(0,0,W,H);

  const cs = getComputedStyle(document.documentElement);
  const accent = cs.getPropertyValue('--accent').trim();
  const line = cs.getPropertyValue('--hair').trim();
  const ink3 = cs.getPropertyValue('--ink-2').trim();
  const surface = cs.getPropertyValue('--card').trim();

  const padL = 44, padR = 12, padT = 12, padB = 24;
  const w = W - padL - padR, h = H - padT - padB;

  const t0 = parseDate(byDate[0].date).getTime();
  const t1 = parseDate(byDate[byDate.length-1].date).getTime();
  const span = Math.max(1, t1 - t0);
  const x = c => padL + (byDate.length === 1 ? w/2 : ((parseDate(c.date).getTime() - t0) / span) * w);
  const y = v => padT + h - (Math.max(0, Math.min(100, v)) / 100) * h;

  g.strokeStyle = line; g.lineWidth = 1;
  g.font = '12px "Helvetica Neue", Helvetica, Roboto, sans-serif'; g.fillStyle = ink3; g.textAlign = 'right';
  [0,25,50,75,100].forEach(v => {
    const yy = Math.round(y(v)) + .5;
    g.beginPath(); g.moveTo(padL, yy); g.lineTo(W - padR, yy); g.stroke();
    g.fillText(v + '%', padL - 7, yy + 3.5);
  });

  chartPts = byDate.map(c => ({ x: x(c), y: y(pct(c)), c }));

  const grad = g.createLinearGradient(0, padT, 0, padT + h);
  grad.addColorStop(0, hexA(accent, .12));
  grad.addColorStop(1, hexA(accent, 0));
  g.beginPath();
  g.moveTo(chartPts[0].x, padT + h);
  chartPts.forEach(p => g.lineTo(p.x, p.y));
  g.lineTo(chartPts[chartPts.length-1].x, padT + h);
  g.closePath(); g.fillStyle = grad; g.fill();

  g.beginPath();
  chartPts.forEach((p,i) => i ? g.lineTo(p.x,p.y) : g.moveTo(p.x,p.y));
  g.strokeStyle = accent; g.lineWidth = 2; g.lineJoin = 'round'; g.lineCap = 'round'; g.stroke();

  chartPts.forEach((p,i) => {
    const last = i === chartPts.length - 1;
    g.beginPath(); g.arc(p.x, p.y, last ? 5 : 3, 0, Math.PI*2);
    g.fillStyle = last ? accent : surface; g.fill();
    g.strokeStyle = accent; g.lineWidth = 2; g.stroke();
  });

  g.fillStyle = ink3; g.textAlign = 'left';
  g.fillText(fmtShort(byDate[0].date), padL, H - 7);
  g.textAlign = 'right';
  g.fillText(fmtShort(byDate[byDate.length-1].date), W - padR, H - 7);

  wireTip(cv, g, W, padT, h, accent, line, dpr);
}
function hexA(hex, a){
  const h = hex.replace('#','');
  const n = parseInt(h.length === 3 ? h.split('').map(c=>c+c).join('') : h, 16);
  return 'rgba(' + ((n>>16)&255) + ',' + ((n>>8)&255) + ',' + (n&255) + ',' + a + ')';
}
function wireTip(cv, g, W, padT, h, accent, line, dpr){
  const tip = document.getElementById('tip');
  const snapshot = g.getImageData(0, 0, cv.width, cv.height);
  const move = e => {
    const r = cv.getBoundingClientRect();
    const mx = (e.touches ? e.touches[0].clientX : e.clientX) - r.left;
    let near = chartPts[0], d = Infinity;
    chartPts.forEach(p => { const dd = Math.abs(p.x - mx); if (dd < d){ d = dd; near = p; } });
    g.putImageData(snapshot, 0, 0);
    g.save();
    g.setTransform(dpr,0,0,dpr,0,0);
    g.beginPath(); g.moveTo(near.x, padT); g.lineTo(near.x, padT + h);
    g.strokeStyle = line; g.lineWidth = 1; g.stroke();
    g.beginPath(); g.arc(near.x, near.y, 6, 0, Math.PI*2);
    g.fillStyle = accent; g.fill();
    g.restore();
    const c = near.c;
    tip.innerHTML = '<div class="t-d">' + esc(fmtDate(c.date)) + '</div>' +
      '<div class="t-v">' + num(pct(c),1) + '%</div>' +
      '<div class="t-s">' + num(c.score,1) + '/' + num(c.maxScore,0) + (c.shots ? ' · ' + c.shots + ' shots' : '') + '</div>' +
      '<div class="t-s">' + esc(weaponText(c)) + '</div>';
    tip.style.opacity = '1';
    const tw = tip.offsetWidth;
    tip.style.left = Math.max(4, Math.min(W - tw - 4, near.x - tw/2)) + 'px';
    tip.style.top = Math.max(4, near.y - tip.offsetHeight - 12) + 'px';
  };
  const out = () => { g.putImageData(snapshot, 0, 0); tip.style.opacity = '0'; };
  cv.addEventListener('mousemove', move);
  cv.addEventListener('mouseleave', out);
  cv.addEventListener('touchstart', move, {passive:true});
  cv.addEventListener('touchmove', move, {passive:true});
  cv.addEventListener('touchend', out);
}

/* ---------------- render : gallery ---------------- */
function renderGallery(){
  const el = document.getElementById('gallery');
  const list = visible();
  const ssel = sightOf(state.wid, state.sight);
  document.getElementById('gal-title').textContent =
    state.page === 'weapon' ? (ssel ? ssel.label : 'Every card') : 'Every card';

  document.getElementById('gal-head').hidden = !list.length;
  if (!state.ready){ el.innerHTML = '<div class="empty"><p>Opening your log…</p></div>'; return; }

  if (!list.length){
    el.innerHTML = '<div class="empty">' + targetFace(null, '6black') +
      '<h3>' + (state.cards.length ? 'Nothing here yet' : 'No cards yet') + '</h3>' +
      '<p>' + (state.cards.length
        ? 'No cards logged here so far.'
        : 'Add your first card — just a date and the weapon. Photo, card type, shots and score are all optional.') + '</p>' +
      '<button class="btn btn-primary" id="empty-add">Log a card</button></div>';
    const ea = document.getElementById('empty-add');
    if (ea) ea.addEventListener('click', () => openForm());
    return;
  }

  const groups = [];
  list.forEach(c => {
    const g = groups[groups.length - 1];
    if (g && g.key === c.date) g.items.push(c);
    else groups.push({ key: c.date, items: [c] });
  });

  el.innerHTML = groups.map(g =>
    '<div class="day"><span>' + esc(fmtLong(g.key)) + '</span>' +
    '<span class="cnt">' + g.items.length + ' card' + (g.items.length > 1 ? 's' : '') + '</span></div>' +
    '<div class="grid">' + g.items.map(cardTile).join('') + '</div>'
  ).join('');

  el.querySelectorAll('.card').forEach(b => b.addEventListener('click', () => openDetail(b.dataset.id)));
}

function cardTile(c){
  const p = pct(c);
  const t = typeOf(c.cardType);
  const label = [fmtDate(c.date), weaponText(c), t ? t.label : null,
    c.score == null ? null : num(c.score,1) + (c.maxScore ? ' of ' + num(c.maxScore,0) : '') + ' points',
    p === null ? null : num(p,1) + '%'].filter(Boolean).join(', ');
  return '<button class="card" data-id="' + c.id + '" aria-label="' + esc(label) + '" title="' + esc(label) + '">' +
    (c.thumb ? '<img src="' + c.thumb + '" alt="">' : targetFace(p, c.cardType)) +
    (p === null ? '' : '<span class="pctx">' + num(p,0) + '%</span>') +
    '</button>';
}

const DOW = ['M','T','W','T','F','S','S'];

/* Wide enough to keep the chosen day open beside the month. */
const WIDE = window.matchMedia('(min-width:960px)');

function renderAttend(){
  const el = document.getElementById('attend');
  if (!el) return;
  if (state.page !== 'calendar'){ el.innerHTML = ''; return; }
  if (!state.selDay) state.selDay = todayISO();
  if (!state.calMonth) state.calMonth = state.selDay.slice(0, 7);

  const key = state.calMonth;
  const [y, m] = key.split('-').map(Number);
  const lead = (new Date(y, m - 1, 1).getDay() + 6) % 7;      // weeks start Monday
  const daysInMonth = new Date(y, m, 0).getDate();
  const total = Math.ceil((lead + daysInMonth) / 7) * 7;

  const cells = [];
  for (let i = 0; i < total; i++){
    const dt = new Date(y, m - 1, 1 - lead + i);
    const iso = isoOf(dt);
    cells.push({ iso, n: dt.getDate(), out: iso.slice(0,7) !== key });
  }

  const byDay = {};
  state.cards.filter(matches).forEach(c => (byDay[c.date] = byDay[c.date] || []).push(c));
  Object.values(byDay).forEach(list =>
    list.sort((x,y2) => (x.createdAt||'').localeCompare(y2.createdAt||'')));

  renderGlow();
  el.innerHTML = '<div class="calwrap">' +
    '<div class="cal">' +
      '<div class="cal-head">' +
        '<div class="cal-title"><h2>' + monthLabel(key) + '</h2></div>' +
        '<div class="cal-navs">' +
          '<button class="cal-nav" id="cal-prev" aria-label="Previous month">' +
            '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3 5 8l5 5"/></svg></button>' +
          '<button class="cal-nav" id="cal-today" aria-label="Jump to today">Today</button>' +
          '<button class="cal-nav" id="cal-next" aria-label="Next month">' +
            '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="m6 3 5 5-5 5"/></svg></button>' +
        '</div>' +
      '</div>' +
      '<div class="dow">' + DOW.map((d,i) => '<span' + (i > 4 ? ' class="we"' : '') + '>' + d + '</span>').join('') + '</div>' +
      '<div class="cal-grid">' + cells.map(c => dayCell(c, byDay[c.iso])).join('') + '</div>' +
    '</div>' +
    (WIDE.matches ? '<aside class="dayside">' + daySheetHTML(state.selDay) + '</aside>' : '') +
  '</div>';
  if (WIDE.matches) wireDaySheet();

  document.getElementById('cal-prev').addEventListener('click', () => { state.calMonth = shiftMonth(key, -1); renderAttend(); });
  document.getElementById('cal-next').addEventListener('click', () => { state.calMonth = shiftMonth(key,  1); renderAttend(); });
  document.getElementById('cal-today').addEventListener('click', () => {
    state.selDay = todayISO(); state.calMonth = state.selDay.slice(0,7); renderAttend();
  });

  el.querySelectorAll('.cd[data-d]').forEach(b => b.addEventListener('click', () => {
    const iso = b.dataset.d;
    state.selDay = iso;
    if (WIDE.matches){ state.calMonth = iso.slice(0,7); renderAttend(); return; }
    if (iso.slice(0,7) !== state.calMonth){ state.calMonth = iso.slice(0,7); renderAttend(); }
    else el.querySelectorAll('.cd').forEach(x => x.classList.toggle('sel', x.dataset.d === iso));
    openDaySheet(iso);
  }));
}

function dayCell(c, cards){
  const cls = ['cd'];
  if (c.out) cls.push('out');
  if (isWeekend(c.iso)) cls.push('we');
  if (c.iso === todayISO()) cls.push('today');
  if (c.iso === state.selDay) cls.push('sel');

  const s = dayState(c.iso);
  if (cards && cards.length) return stackCell(c, cards, cls);

  if (s === 'went') cls.push('went');
  if (s === 'missed') cls.push('missed');
  if (s === 'future') cls.push('fut');
  const label = fmtDate(c.iso) + (s === 'went' ? ' · went' : s === 'missed' ? ' · missed' : '');
  return '<button class="' + cls.join(' ') + '" data-d="' + c.iso + '" aria-label="' + esc(label) + '"' +
    (c.iso === state.selDay ? ' aria-current="date"' : '') + '>' +
    '<span class="num">' + c.n + '</span>' +
    (s === 'went' || s === 'missed' ? '<i class="mk"></i>' : '') +
    '</button>';
}

/* The day you tapped, lifted off the calendar as its own card. */
function openDaySheet(iso){
  openModal(daySheetHTML(iso));
  wireDaySheet();
}
function refreshDaySheet(){
  if (!document.querySelector('.sheet .daypanel')) return;
  openModal(daySheetHTML(state.selDay), true);
  wireDaySheet();
}

function daySheetHTML(iso){
  const cards = state.cards.filter(c => c.date === iso && matches(c))
    .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
  const d = parseDate(iso);
  const s = dayState(iso);
  const future = iso > todayISO();
  const hrs = hoursOf(iso);

  let marks = '';
  if (!cards.length && !future){
    marks = '<div class="dp-row"><span class="dp-lab">Did you go?</span>' +
      '<div class="seg" id="day-mark">' +
        '<button type="button" data-v="went" aria-pressed="' + (s === 'went') + '">Went</button>' +
        '<button type="button" data-v="missed" aria-pressed="' + (s === 'missed') + '">Didn\'t go</button>' +
      '</div></div>';
  }

  let hours = '';
  if (!future && s !== 'missed'){
    hours = '<div class="dp-row"><span class="dp-lab">Session length</span>' +
      '<div class="hrow">' +
        '<button type="button" class="hstep" data-h="-0.5" aria-label="Half an hour less">\u2212</button>' +
        '<input id="dp-h" type="number" min="0" max="24" step="0.25" inputmode="decimal" placeholder="\u2014" value="' + (hrs || '') + '">' +
        '<span class="hunit">hrs</span>' +
        '<button type="button" class="hstep" data-h="0.5" aria-label="Half an hour more">+</button>' +
      '</div></div>';
  }

  const shown = cards.slice(-4);
  const body = cards.length
    ? '<button class="dp-stack" id="dp-spread" aria-label="Open ' + cards.length + ' cards">' +
        '<span class="dp-fan">' + shown.map((c, k) =>
          '<span class="th" style="transform:rotate(' + (tilt(c.id) / (k === shown.length - 1 ? 3 : 1)).toFixed(1) +
          'deg) translateX(' + ((k - (shown.length - 1) / 2) * 8).toFixed(1) + 'px);z-index:' + (k + 1) + '">' +
          (c.thumb ? '<img src="' + c.thumb + '" alt="">' : targetFace(pct(c), c.cardType)) + '</span>').join('') +
        '</span>' +
        '<span class="dp-meta"><b>' + cards.length + ' card' + (cards.length > 1 ? 's' : '') + '</b>' +
          '<small>' + esc(daySummary(cards)) + '</small>' +
          '<em>Tap to open</em></span>' +
      '</button>'
    : '<p class="dp-none">' + (future ? 'Still to come.' : 'No cards from this day yet.') + '</p>';

  return '<div class="sheet-head dp-head-bar">' +
      '<h2><b>' + d.getDate() + '</b> ' + DAYS[d.getDay()] + '</h2>' + closeIcon +
    '</div>' +
    '<div class="sheet-body daypanel">' +
      '<div class="dp-date">' + esc(fmtDate(iso)) + '</div>' +
      body + hours + marks +
    '</div>' +
    '<div class="sheet-foot">' +
      '<button class="btn btn-primary wide" id="dp-add">' +
        '<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M8 3v10M3 8h10"/></svg>' +
        'Add card</button>' +
    '</div>';
}

function daySummary(cards){
  const scored = cards.filter(c => pct(c) !== null);
  const shots = cards.reduce((t, c) => t + (c.shots || 0), 0);
  const bits = [];
  if (scored.length) bits.push('best ' + num(Math.max.apply(null, scored.map(pct)), 1) + '%');
  if (shots) bits.push(shots + ' shots');
  const kinds = [...new Set(cards.map(c => (typeOf(c.cardType) || {}).label).filter(Boolean))];
  if (kinds.length) bits.push(kinds.join(', '));
  return bits.join(' \u00b7 ') || 'No scores yet';
}

function wireDaySheet(){
  const add = document.getElementById('dp-add');
  if (add) add.addEventListener('click', () => openForm(null, state.selDay));

  const spread = document.getElementById('dp-spread');
  if (spread) spread.addEventListener('click', () => openSpread(state.selDay));

  const mark = document.getElementById('day-mark');
  if (mark) mark.addEventListener('click', e => {
    const b = e.target.closest('button[data-v]');
    if (!b) return;
    const want = b.dataset.v === 'went';
    saveDay(state.selDay, { went: dayRec(state.selDay).went === want ? null : want });
  });

  const h = document.getElementById('dp-h');
  if (h){
    const commit = v => {
      const n = Math.max(0, Math.min(24, Math.round(v * 4) / 4));
      saveDay(state.selDay, { hours: n, went: n > 0 ? true : dayRec(state.selDay).went });
    };
    h.addEventListener('change', () => commit(Number(h.value) || 0));
    document.querySelectorAll('.hstep').forEach(b => b.addEventListener('click', () =>
      commit((Number(h.value) || 0) + Number(b.dataset.h))));
  }
}

/* The stack, opened out: cards start collapsed and fan into place one after
   another, then tapping one lifts it to full size. */
function openSpread(iso){
  const cards = state.cards.filter(c => c.date === iso && matches(c))
    .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
  if (!cards.length) return;

  document.getElementById('spread-root').innerHTML =
    '<div class="spread" id="spread">' +
      '<div class="sp-bar">' +
        '<button class="sp-btn" id="sp-back" aria-label="Close">' +
          '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M5 5l10 10M15 5 5 15"/></svg></button>' +
        '<span class="sp-title">' + esc(fmtDate(iso)) + ' \u00b7 ' + cards.length + ' card' + (cards.length > 1 ? 's' : '') + '</span>' +
      '</div>' +
      '<div class="sp-grid" id="sp-grid">' + cards.map((c, i) =>
        '<button class="sp-item" data-id="' + c.id + '" style="--i:' + i + ';--r:' + (tilt(c.id) / 2).toFixed(1) + 'deg">' +
          '<span class="sp-face">' + (c.thumb ? '<img src="' + c.thumb + '" alt="">' : targetFace(pct(c), c.cardType)) + '</span>' +
          '<span class="sp-cap">' + (c.score == null ? esc((typeOf(c.cardType) || {}).label || 'Logged')
            : num(c.score,1) + (c.maxScore ? ' / ' + num(c.maxScore,0) : '')) +
            (pct(c) === null ? '' : '<b>' + num(pct(c),1) + '%</b>') + '</span>' +
        '</button>').join('') + '</div>' +
      '<div class="sp-view" id="sp-view" hidden></div>' +
    '</div>';

  document.body.style.overflow = 'hidden';
  const el = document.getElementById('spread');
  requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add('open')));

  document.getElementById('sp-back').addEventListener('click', closeSpread);
  document.querySelectorAll('.sp-item').forEach(b =>
    b.addEventListener('click', () => showInSpread(b.dataset.id)));
}

async function showInSpread(id){
  const c = state.cards.find(z => z.id === id);
  if (!c) return;
  const view = document.getElementById('sp-view');
  const p = pct(c);
  const t = typeOf(c.cardType);
  view.hidden = false;
  view.innerHTML =
    '<button class="sp-btn sp-vback" aria-label="Back to the day">' +
      '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4 6 10l6 6"/></svg></button>' +
    '<div class="sp-big">' + (c.thumb ? '<img id="sp-img" src="' + c.thumb + '" alt="">' : targetFace(p, c.cardType)) + '</div>' +
    '<div class="sp-info">' +
      '<h3>' + (c.score == null ? esc(weaponText(c)) : num(c.score,1) + (c.maxScore ? ' / ' + num(c.maxScore,0) : '')) + '</h3>' +
      '<p>' + [weaponText(c), t ? t.label : null, c.shots ? c.shots + ' shots' : null,
               p === null ? null : num(p,1) + '%'].filter(Boolean).map(esc).join(' \u00b7 ') + '</p>' +
      (c.notes ? '<p class="sp-notes">' + esc(c.notes) + '</p>' : '') +
      '<div class="sp-acts">' +
        '<button class="sp-act" id="sp-edit">Edit</button>' +
        '<button class="sp-act danger" id="sp-del">Delete</button>' +
      '</div>' +
    '</div>';
  requestAnimationFrame(() => view.classList.add('on'));

  view.querySelector('.sp-vback').addEventListener('click', () => {
    view.classList.remove('on');
    setTimeout(() => { view.hidden = true; view.innerHTML = ''; }, 240);
  });
  document.getElementById('sp-edit').addEventListener('click', () => { closeSpread(); openForm(id); });
  document.getElementById('sp-del').addEventListener('click', () => { closeSpread(); confirmDelete(id); });

  if (c.thumb){
    const full = await getPhoto(id);
    const img = document.getElementById('sp-img');
    if (full && img) img.src = full;
  }
}

function closeSpread(){
  const el = document.getElementById('spread');
  if (!el) return;
  el.classList.remove('open');
  document.body.style.overflow = document.querySelector('.scrim') ? 'hidden' : '';
  setTimeout(() => { document.getElementById('spread-root').innerHTML = ''; }, 280);
}

/* Fanned like a handful of cards dropped on the date. The angle is derived
   from the card id so it stays put between renders instead of reshuffling. */
function tilt(id){
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) & 0xffff;
  return (h % 17) - 8;
}

function stackCell(cell, cards, cls){
  const shown = cards.slice(-3);                 // topmost is the most recent
  const label = fmtDate(cell.iso) + ' · ' + cards.length + ' card' + (cards.length > 1 ? 's' : '');
  const layers = shown.map((c, i) => {
    const top = i === shown.length - 1;
    const deg = top ? tilt(c.id) / 3 : tilt(c.id);
    return '<span class="th" style="transform:rotate(' + deg.toFixed(1) + 'deg);z-index:' + (i + 1) + '">' +
      (c.thumb ? '<img src="' + c.thumb + '" alt="">' : targetFace(pct(c), c.cardType)) + '</span>';
  }).join('');
  return '<button class="' + cls.concat('shot').join(' ') + '" data-d="' + cell.iso + '"' +
    ' title="' + esc(label) + '" aria-label="' + esc(label) + '">' +
    '<span class="stack">' + layers + '</span>' +
    (cards.length > 1 ? '<span class="ct">' + cards.length + '</span>' : '') +
    '</button>';
}

function renderAll(){
  document.body.dataset.page = state.page;
  const cardy = state.page === 'cards' || state.page === 'weapon';
  const statsy = state.page === 'weapon';
  document.getElementById('gal-head').hidden = !cardy;
  document.getElementById('gallery').hidden = !cardy;
  document.getElementById('dash').hidden = !statsy;

  renderTabs();
  renderScope();
  renderNav();
  renderAttend();
  renderWeapons();
  renderYou();
  if (statsy) renderDash(); else document.getElementById('dash').innerHTML = '';
  if (cardy) renderGallery();
}

/* ---------------- modal plumbing ---------------- */
function closeModal(){
  const root = document.getElementById('modal-root');
  const scrim = root.querySelector('.scrim');
  document.body.style.overflow = '';
  if (!scrim){ root.innerHTML = ''; return; }
  scrim.classList.add('closing');
  setTimeout(() => { if (root.querySelector('.closing')) root.innerHTML = ''; }, 250);
}
function openModal(html, still){
  const root = document.getElementById('modal-root');
  root.innerHTML = '<div class="scrim" id="scrim"><div class="sheet' + (still ? ' still' : '') + '" role="dialog" aria-modal="true">' + html + '</div></div>';
  document.body.style.overflow = 'hidden';
  document.getElementById('scrim').addEventListener('mousedown', e => { if (e.target.id === 'scrim') closeModal(); });
  root.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', closeModal));
}
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (document.getElementById('spread')) closeSpread(); else closeModal();
});
const closeIcon = '<button class="x" data-close aria-label="Close"><svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M5 5l10 10M15 5L5 15"/></svg></button>';
const photoIcon = '<svg class="icon" style="width:24px;height:24px;color:var(--ink-3)" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="m3 16 5-4 4 3 3-2 6 5"/></svg>';

/* ---------------- form ---------------- */
let pendingThumb = null, pendingFull = null, photoTouched = false;

function openForm(id, presetDate){
  const c = id ? state.cards.find(z => z.id === id) : null;
  pendingThumb = c ? (c.thumb || null) : null;
  pendingFull = null;
  photoTouched = false;

  let chosenType = c ? (c.cardType || '')
    : (state.profile.defaultType || localStorage.getItem(LAST_TYPE) || '');
  let chosenWeapon = c ? c.weapon
    : (state.filter !== 'ALL' ? state.filter
      : (state.profile.defaultWeapon || localStorage.getItem(LAST_WEAPON) || 'airrifle'));
  if (!weaponOf(chosenWeapon)) chosenWeapon = 'airrifle';
  let chosenSight = c ? (c.sight || '')
    : (state.filter !== 'ALL' && state.sight !== 'ALL' ? state.sight : (localStorage.getItem(LAST_SIGHT) || ''));

  openModal(
    '<div class="sheet-head"><h2>' + (c ? 'Edit card' : 'New target card') + '</h2>' + closeIcon + '</div>' +
    '<div class="sheet-body"><div class="fields">' +
      '<div class="f full"><label>Card photo (optional)</label>' +
        '<label class="drop" id="drop">' +
          '<div id="drop-prev">' + (pendingThumb ? '<img src="' + pendingThumb + '" alt="">' : photoIcon) + '</div>' +
          '<div class="txt" id="drop-txt">' + (pendingThumb ? 'Photo attached — tap to replace' : 'Snap or upload the card') + '</div>' +
          '<input type="file" id="f-photo" accept="image/*">' +
        '</label>' +
        (c && c.thumb ? '<button type="button" class="btn btn-ghost" id="rm-photo" style="align-self:flex-start;margin-top:4px">Remove photo</button>' : '') +
      '</div>' +
      '<div class="f full"><label>Card</label>' +
        '<div class="seg" id="f-type" role="group" aria-label="Card type">' +
          CARD_TYPES.map(t => '<button type="button" data-t="' + t.id + '" aria-pressed="' +
            (chosenType === t.id) + '">' + t.label + '</button>').join('') +
        '</div></div>' +
      '<div class="f full"><label for="f-date">Date</label><input id="f-date" type="date" value="' + (c ? c.date : (presetDate || todayISO())) + '" max="2100-12-31"></div>' +
      '<div class="f full"><label>Weapon</label>' +
        '<div class="seg seg-wide" id="f-weapon" role="group" aria-label="Weapon">' +
          WEAPONS.map(w => '<button type="button" data-w="' + w.id + '" aria-pressed="' +
            (chosenWeapon === w.id) + '">' + esc(w.label) + '</button>').join('') +
        '</div></div>' +
      '<div class="f full" id="f-sight-wrap"><label>Sight</label>' +
        '<div class="seg" id="f-sight" role="group" aria-label="Sight">' +
          (weaponOf(chosenWeapon) || {sights:[]}).sights.map(s => '<button type="button" data-s="' + s.id +
            '" aria-pressed="' + (chosenSight === s.id) + '">' + esc(s.label) + '</button>').join('') +
        '</div></div>' +
      '<div class="f full"><label for="f-disc">Discipline / range (optional)</label>' +
        '<input id="f-disc" placeholder="10m standing" value="' + esc(c ? c.discipline || '' : '') + '"></div>' +
      '<div class="f f-num"><label for="f-shots">Shots / attempts (optional)</label><input id="f-shots" type="number" min="1" step="1" inputmode="numeric" placeholder="—" value="' + (c && c.shots ? c.shots : '') + '"></div>' +
      '<div class="f f-num"><label for="f-max">Possible score (optional)</label><input id="f-max" type="number" min="1" step="any" inputmode="decimal" placeholder="—" value="' + (c && c.maxScore ? c.maxScore : '') + '"><span class="note">Fills in as shots × 10. Leave blank and the card just records points.</span></div>' +
      '<div class="f f-num full"><label for="f-score">Points scored (optional)</label><input id="f-score" type="number" min="0" step="any" inputmode="decimal" value="' + (c && c.score != null ? c.score : '') + '" placeholder="—"></div>' +
      '<div class="f full"><label for="f-notes">Notes (optional)</label>' +
        '<textarea id="f-notes" placeholder="Wind, hold, pellet, what felt off…">' + esc(c ? c.notes || '' : '') + '</textarea></div>' +
    '</div><div class="err" id="err"></div></div>' +
    '<div class="sheet-foot">' +
      (c ? '<button class="btn btn-danger" id="f-del" style="margin-right:auto">Delete</button>' : '') +
      '<button class="btn btn-ghost" data-close>Cancel</button>' +
      '<button class="btn btn-primary" id="f-save">' + (c ? 'Save changes' : 'Add card') + '</button>' +
    '</div>'
  );

  const shots = document.getElementById('f-shots');
  const max = document.getElementById('f-max');
  let maxTouched = !!(c && c.maxScore);

  const wseg = document.getElementById('f-weapon');
  const sseg = document.getElementById('f-sight');
  const swrap = document.getElementById('f-sight-wrap');
  function paintSights(){
    const w = weaponOf(chosenWeapon);
    const has = !!(w && w.sights.length);
    swrap.hidden = !has;
    sseg.innerHTML = has ? w.sights.map(s => '<button type="button" data-s="' + s.id +
      '" aria-pressed="' + (chosenSight === s.id) + '">' + esc(s.label) + '</button>').join('') : '';
  }
  paintSights();
  wseg.addEventListener('click', e => {
    const b = e.target.closest('button[data-w]');
    if (!b || chosenWeapon === b.dataset.w) return;
    chosenWeapon = b.dataset.w;
    chosenSight = '';
    wseg.querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.w === chosenWeapon)));
    paintSights();
  });
  sseg.addEventListener('click', e => {
    const b = e.target.closest('button[data-s]');
    if (!b) return;
    chosenSight = (chosenSight === b.dataset.s) ? '' : b.dataset.s;
    sseg.querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.s === chosenSight)));
  });

  const seg = document.getElementById('f-type');
  seg.addEventListener('click', e => {
    const b = e.target.closest('button[data-t]');
    if (!b) return;
    chosenType = (chosenType === b.dataset.t) ? '' : b.dataset.t;
    seg.querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.t === chosenType)));
  });

  max.addEventListener('input', () => { maxTouched = true; });
  shots.addEventListener('input', () => {
    if (maxTouched) return;
    const n = Number(shots.value);
    max.value = (shots.value.trim() && Number.isFinite(n) && n > 0) ? n * 10 : '';
  });

  document.getElementById('f-photo').addEventListener('change', async e => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    const txt = document.getElementById('drop-txt');
    txt.textContent = 'Processing…';
    try{
      pendingThumb = await compress(f, 300, .74, MAX_THUMB);
      pendingFull  = await compress(f, 1600, .84, MAX_PHOTO);
      photoTouched = true;
      document.getElementById('drop-prev').innerHTML = '<img src="' + pendingThumb + '" alt="">';
      txt.textContent = 'Photo attached — tap to replace';
    }catch(err){
      txt.textContent = "Couldn't read that image. Try a JPG or PNG.";
    }
  });

  const rm = document.getElementById('rm-photo');
  if (rm) rm.addEventListener('click', () => {
    pendingThumb = null; pendingFull = null; photoTouched = true;
    document.getElementById('drop-prev').innerHTML = photoIcon;
    document.getElementById('drop-txt').textContent = 'Snap or upload the card';
    rm.remove();
  });

  const del = document.getElementById('f-del');
  if (del) del.addEventListener('click', () => confirmDelete(c.id));

  document.getElementById('f-save').addEventListener('click', () => save(c));
}

async function save(existing){
  const err = document.getElementById('err');
  const date = document.getElementById('f-date').value;
  const wsel = document.querySelector('#f-weapon button[aria-pressed="true"]');
  const weapon = wsel ? wsel.dataset.w : '';
  const ssel = document.querySelector('#f-sight button[aria-pressed="true"]');
  const sight = ssel ? ssel.dataset.s : '';
  const discipline = document.getElementById('f-disc').value.trim();
  const rawShots = document.getElementById('f-shots').value.trim();
  const rawMax = document.getElementById('f-max').value.trim();
  const rawScore = document.getElementById('f-score').value.trim();
  const shots = rawShots === '' ? null : Number(rawShots);
  const maxScore = rawMax === '' ? null : Number(rawMax);
  const score = rawScore === '' ? null : Number(rawScore);
  const notes = document.getElementById('f-notes').value.trim();

  if (!date) return err.textContent = 'Pick the date you shot this card.';
  if (!weapon) return err.textContent = 'Pick the weapon — it groups the gallery.';
  if (rawScore !== '' && (!Number.isFinite(score) || score < 0)) return err.textContent = 'Points scored must be 0 or more, or left blank.';
  if (shots !== null && (!Number.isFinite(shots) || shots < 1)) return err.textContent = 'Shots must be at least 1, or left blank.';
  if (maxScore !== null && (!Number.isFinite(maxScore) || maxScore <= 0)) return err.textContent = 'Possible score must be more than 0, or left blank.';
  if (score !== null && maxScore !== null && score > maxScore) return err.textContent = 'Points scored is higher than the possible score — check both numbers.';

  const chosenTypeAtSave = document.getElementById('f-type')
    .querySelector('button[aria-pressed="true"]');
  const cardType = chosenTypeAtSave ? chosenTypeAtSave.dataset.t : '';
  if (cardType) localStorage.setItem(LAST_TYPE, cardType); else localStorage.removeItem(LAST_TYPE);
  localStorage.setItem(LAST_WEAPON, weapon);
  if (sight) localStorage.setItem(LAST_SIGHT, sight); else localStorage.removeItem(LAST_SIGHT);

  const btn = document.getElementById('f-save');
  btn.disabled = true; btn.textContent = 'Saving…';

  const card = {
    id: existing ? existing.id : uid(),
    date, weapon, sight, discipline, shots, score, maxScore, notes,
    cardType,
    thumb: photoTouched ? pendingThumb : (existing ? existing.thumb || null : null),
    createdAt: existing ? existing.createdAt || new Date().toISOString() : new Date().toISOString()
  };

  try{
    await putCard(card, photoTouched ? (pendingFull || null) : undefined);
    closeModal();
  }catch(e){
    btn.disabled = false; btn.textContent = existing ? 'Save changes' : 'Add card';
    err.textContent = (e && e.name === 'QuotaExceededError')
      ? 'This browser is out of storage — remove a few photos to make room.'
      : "Couldn't save that card. Try again.";
  }
}

/* ---------------- detail ---------------- */
async function openDetail(id){
  const c = state.cards.find(z => z.id === id);
  if (!c) return;
  const p = pct(c);
  const ring = p === null ? null : Math.max(1, Math.min(10, Math.round(p / 10)));

  openModal(
    '<div class="sheet-head"><h2>' + esc(fmtDate(c.date)) + '</h2>' + closeIcon + '</div>' +
    '<div class="sheet-body">' +
      '<div id="d-media">' + (c.thumb
        ? '<img class="detail-photo" id="d-img" src="' + c.thumb + '" alt="Target card from ' + esc(fmtDate(c.date)) + '">'
        : '<div class="detail-face">' + targetFace(p, c.cardType) + '</div>') + '</div>' +
      '<dl class="dl">' +
        '<div><dt>Weapon</dt><dd>' + esc(weaponText(c)) + '</dd></div>' +
        (typeOf(c.cardType) ? '<div><dt>Card</dt><dd>' + esc(typeOf(c.cardType).label) + '</dd></div>' : '') +
        (c.score == null ? '' : '<div><dt>Points</dt><dd>' + num(c.score,1) +
          (c.maxScore ? ' <span style="color:var(--ink-3);font-size:.7em">/ ' + num(c.maxScore,0) + '</span>' : '') + '</dd></div>') +
        (c.shots ? '<div><dt>Shots</dt><dd>' + c.shots + '</dd></div>' : '') +
        (p === null ? '' : '<div><dt>Accuracy</dt><dd>' + num(p,1) + '%</dd></div>') +
      '</dl>' +
      ((ring || c.discipline) ? '<p class="notes" style="color:var(--ink-3);font-size:13px">' +
        (ring ? 'Average shot landed in ring ' + ring : '') +
        (ring && c.discipline ? ' · ' : '') + (c.discipline ? esc(c.discipline) : '') + '</p>' : '') +
      (c.notes ? '<div class="notes">' + esc(c.notes) + '</div>' : '') +
    '</div>' +
    '<div class="sheet-foot">' +
      '<button class="btn btn-danger" id="d-del" style="margin-right:auto">Delete</button>' +
      '<button class="btn btn-ghost" data-close>Close</button>' +
      '<button class="btn btn-primary" id="d-edit">Edit</button>' +
    '</div>'
  );

  document.getElementById('d-edit').addEventListener('click', () => openForm(id));
  document.getElementById('d-del').addEventListener('click', () => confirmDelete(id));

  if (c.thumb){
    const full = await getPhoto(id);
    const img = document.getElementById('d-img');
    if (full && img) img.src = full;
  }
}

function confirmDelete(id){
  const c = state.cards.find(z => z.id === id);
  if (!c) return;
  openModal(
    '<div class="sheet-head"><h2>Delete this card?</h2></div>' +
    '<div class="sheet-body"><p style="margin:0;color:var(--ink-2)">The card from ' + esc(fmtDate(c.date)) +
      ' (' + esc(weaponText(c)) + (c.score == null ? '' : ', ' + num(c.score,1) +
        (c.maxScore ? '/' + num(c.maxScore,0) : '')) + ') will be removed for good.</p></div>' +
    '<div class="sheet-foot"><button class="btn btn-ghost" data-close>Keep it</button>' +
    '<button class="btn btn-danger" id="yes">Delete card</button></div>'
  );
  document.getElementById('yes').addEventListener('click', async () => {
    const b = document.getElementById('yes');
    b.disabled = true; b.textContent = 'Deleting…';
    try{ await removeCard(id); closeModal(); }
    catch(e){ b.disabled = false; b.textContent = 'Delete card'; }
  });
}

/* ---------------- photo compression ---------------- */
function compress(file, maxDim, quality, maxChars){
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      let w = img.naturalWidth, h = img.naturalHeight;
      if (!w || !h) return rej(new Error('empty'));
      const s = Math.min(1, maxDim / Math.max(w,h));
      w = Math.max(1, Math.round(w*s)); h = Math.max(1, Math.round(h*s));
      const cv = document.createElement('canvas');
      cv.width = w; cv.height = h;
      const g = cv.getContext('2d');
      g.fillStyle = '#fff'; g.fillRect(0,0,w,h);
      g.drawImage(img, 0, 0, w, h);
      let q = quality, out = cv.toDataURL('image/jpeg', q);
      while (out.length > maxChars && q > 0.3){ q -= 0.1; out = cv.toDataURL('image/jpeg', q); }
      if (out.length > maxChars) return rej(new Error('too big'));
      res(out);
    };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('decode')); };
    img.src = url;
  });
}

/* ---------------- data : export, backup, restore ---------------- */
function download(filename, text, mime){
  const blob = new Blob([text], { type: mime || 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportCSV(){
  const list = visible();
  if (!list.length) return;
  const head = ['date','weapon','sight','card_type','discipline','shots','points_scored','possible_score','accuracy_pct','notes'];
  const rows = list.map(c => {
    const p = pct(c);
    const w = weaponOf(c.weapon), s = sightOf(c.weapon, c.sight);
    return [c.date, w ? w.label : c.weapon, s ? s.label : '', typeOf(c.cardType) ? typeOf(c.cardType).label : '', c.discipline || '', c.shots || '', c.score == null ? '' : c.score, c.maxScore || '',
            p === null ? '' : num(p,2), (c.notes||'').replace(/\n/g,' ')];
  });
  const csv = [head, ...rows].map(r => r.map(v => '"' + String(v).replace(/"/g,'""') + '"').join(',')).join('\n');
  const tag = (state.filter === 'ALL' ? 'all-weapons' : state.filter) +
    (state.filter === 'airrifle' && state.sight !== 'ALL' ? '-' + state.sight : '');
  download('aperture-' + tag + '-' + todayISO() + '.csv', csv, 'text/csv');
}

async function backupJSON(){
  const photos = await wrap(tx('photos', 'readonly').getAll());
  const days = await wrap(tx('days', 'readonly').getAll());
  const payload = { app: 'aperture', version: 2, exportedAt: new Date().toISOString(), cards: state.cards, photos, days };
  download('aperture-backup-' + todayISO() + '.json', JSON.stringify(payload), 'application/json');
}

async function restoreJSON(file){
  const text = await file.text();
  let data;
  try{ data = JSON.parse(text); }
  catch(e){ throw new Error("That file is not an Aperture backup."); }
  if (!data || !Array.isArray(data.cards)) throw new Error("That file is not an Aperture backup.");

  const existing = new Set(state.cards.map(c => c.id));
  let added = 0;
  for (const c of data.cards){
    if (!c || !c.id || existing.has(c.id)) continue;
    await wrap(tx('cards', 'readwrite').put(c));
    added++;
  }
  for (const p of (data.photos || [])){
    if (p && p.id) await wrap(tx('photos', 'readwrite').put(p));
  }
  for (const dy of (data.days || [])){
    if (dy && dy.date && (typeof dy.went === 'boolean' || dy.hours > 0))
      await wrap(tx('days', 'readwrite').put(dy));
  }
  await loadAll();
  renderAll();
  return added;
}

/* ---------------- wiring ---------------- */
document.getElementById('btn-add').addEventListener('click', () => openForm());
document.getElementById('btn-sort').addEventListener('click', () => {
  state.sort = state.sort === 'desc' ? 'asc' : 'desc';
  document.getElementById('sort-label').textContent = state.sort === 'desc' ? 'Newest first' : 'Oldest first';
  renderGallery();
});
let rz;
window.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => { if (state.page === 'weapon') renderDash(); }, 180); });
WIDE.addEventListener('change', () => { closeModal(); renderAttend(); });

state.profile = loadProfile();
applyLook();
loadSession();
state.filter = localStorage.getItem(SCOPE_KEY) || 'ALL';
if (!weaponOf(state.filter)) state.filter = 'ALL';
readHash();
document.getElementById('btn-scope').addEventListener('click', openScope);
document.getElementById('nav-back').addEventListener('click', () => go('#/weapons'));
window.addEventListener('hashchange', () => {
  readHash();
  renderAll();
  const body = document.getElementById('scroller');
  body.scrollTop = 0;
  body.classList.remove('enter');
  void body.offsetWidth;
  body.classList.add('enter');
});
renderGallery();
(async () => {
  try{
    idb = await openDB();
    await loadAll();
    setStatus('Saved on this device');
    maybeNudge();
  }catch(e){
    state.ready = true;
    setStatus('Storage unavailable');
  }
  renderAll();
})();
