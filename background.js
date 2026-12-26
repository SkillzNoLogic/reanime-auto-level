// Re:ANIME Auto Level — service worker.
// One runner tab plays real video; all account requests run in that page's
// origin so the site's own cookies and auth are the only credentials used.

const STORE_KEY = 'ral_state';
const PREF_KEY = 'ral_prefs';
const RUNNER_URL = 'https://reanime.cz/';
const WATCH_BASE = 'https://reanime.cz/watch/';
const CREDIT_POLL_MS = 1400;
const CREDIT_TIMEOUT_MS = 75000;
const VIDEO_LOAD_TIMEOUT_MS = 45000;
const PAGE_READY_TIMEOUT_MS = 30000;
const MAX_HISTORY_PAGES = 40;
const TARGET_MARGIN = 0.02;
const MIN_WATCH_FRACTION = 0.8;
const SELENITE_ACTION_GAP_MS = 450;
const SELENITE_COMMENT_MIN_DELAY_MS = 9000;
const SELENITE_COMMENT_JITTER_MS = 6000;
const SELENITE_BALANCE_REFRESH_MS = 60000;
const SELENITE_RECENT_COMMENTS_MAX = 3000;
const SELENITE_RECENT_ADDS_MAX = 500;

const DEFAULT_RULES = {
  episodeFull: 10,
  episodeDiminished: 2,
  episodesFullPerDay: 8,
  episodesMaxPerDay: 40,
  completion: 50,
  completionsPerDay: 2,
  socialCapPerDay: 20,
  social: 5,
  streakBase: 20,
  streakStep: 5,
  streakMax: 50,
  watchedFraction: 0.5,
  minEpisodeSecs: 240,
  episodeMinGapSecs: 180,
  displayMultiplier: 100,
  minCommentChars: 20,
  watchlistSelenitePerDay: 10,
  ratingSelenitePerDay: 10
};

class AuthError extends Error {
  constructor(message = 'Missing or invalid token') {
    super(message);
    this.name = 'AuthError';
  }
}

function defaultSelenite() {
  return {
    enabled: true,
    active: false,
    day: null,
    available: null,
    aura: null,
    spent: null,
    addsToday: 0,
    ratingsToday: 0,
    commentsToday: 0,
    addsCap: 10,
    ratingsCap: 10,
    watchlistLimitHit: false,
    ratingLimitHit: false,
    addExhausted: false,
    ratingsExhausted: false,
    commentsExhausted: false,
    flagged: false,
    missingRewardStreak: 0,
    lastActionAt: null,
    lastCommentAt: null,
    lastAction: '',
    lastError: null,
    runEarned: 0,
    addedSlugs: [],
    commented: []
  };
}

function emptySeleniteRuntime() {
  return {
    ready: false,
    busy: false,
    pool: [],
    ratedSlugs: new Set(),
    historyKeys: new Set(),
    episodeCache: new Map(),
    commentQueue: [],
    commentSeriesCursor: 0,
    addQueue: [],
    searchOffset: 0,
    recentAdds: new Set(),
    rateCursor: 0,
    rateFailed: new Set(),
    backoffUntil: 0,
    lastBalanceRefreshAt: 0
  };
}

function emptyStats() {
  return {
    startedAt: null,
    xpAtStart: null,
    episodesCredited: 0,
    completions: 0,
    skips: 0,
    errors: 0,
    lastCreditAt: null,
    lastAward: null
  };
}

function defaultState() {
  return {
    version: 1,
    running: false,
    phase: 'idle',
    runnerTabId: null,
    startedAt: null,
    updatedAt: Date.now(),
    message: 'Ready.',
    account: null,
    rules: { ...DEFAULT_RULES },
    today: null,
    current: null,
    episodeState: null,
    stats: emptyStats(),
    source: null,
    prefs: { lang: 'dub' },
    localCredits: {},
    blocked: {},
    selenite: defaultSelenite(),
    seleniteTabId: null,
    log: [],
    lastError: null
  };
}

function emptySession() {
  return {
    ready: false,
    pool: [],
    credited: new Map(),
    blocked: new Map(),
    seriesCache: new Map(),
    exhausted: new Set(),
    slugEvents: new Map(),
    completedSeries: new Set(),
    deferredCount: 0,
    counts: null
  };
}

let state = defaultState();
let session = emptySession();
let jobEpoch = 0;
let creditLoopActive = false;
let lastRelayAt = 0;
let lastPlayAttemptAt = 0;
let lastPersistAt = 0;
let expectedClose = new Set();
let pageReadyCache = new Map();
let pageWaiters = [];
let lastFlix = null;
let loadTimer = null;
let loadingPollTimer = null;
let watchingWatchTimer = null;
let unexpectedNavTimer = null;
let recoveryInFlight = false;
let preparingActive = false;
let initPromise = null;
let seleniteRuntime = emptySeleniteRuntime();
let seleniteKickTimer = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function shortError(error) {
  return String((error && error.message) || error || 'unknown error').slice(0, 240);
}

function fmtNumber(value) {
  const number = Number(value) || 0;
  return number.toLocaleString('en-US');
}

function logLine(text) {
  state.log.unshift({ t: Date.now(), text: String(text) });
  if (state.log.length > 50) state.log.length = 50;
}

function isEpoch(epoch) {
  return state.running && epoch === jobEpoch;
}

async function persist() {
  state.updatedAt = Date.now();
  lastPersistAt = Date.now();
  try {
    await chrome.storage.local.set({ [STORE_KEY]: state, [PREF_KEY]: state.prefs });
  } catch {
    // Storage can transiently reject during shutdown; state stays in memory.
  }
}

function persistThrottled(ms = 3500) {
  if (Date.now() - lastPersistAt >= ms) {
    persist();
  }
}

async function loadFromStorage() {
  let saved = null;
  let savedPrefs = null;
  try {
    const data = await chrome.storage.local.get([STORE_KEY, PREF_KEY]);
    saved = data[STORE_KEY] || null;
    savedPrefs = data[PREF_KEY] || null;
  } catch {}
  state = { ...defaultState(), ...(saved || {}) };
  state.rules = { ...DEFAULT_RULES, ...(state.rules || {}) };
  state.stats = { ...emptyStats(), ...(state.stats || {}) };
  const prefLang = (savedPrefs && savedPrefs.lang) || (state.prefs && state.prefs.lang) || 'dub';
  state.prefs = { lang: prefLang === 'sub' ? 'sub' : 'dub' };
  if (!state.localCredits || typeof state.localCredits !== 'object') state.localCredits = {};
  if (!state.blocked || typeof state.blocked !== 'object') state.blocked = {};
  state.selenite = { ...defaultSelenite(), ...(state.selenite || {}) };
  if (!Array.isArray(state.selenite.addedSlugs)) state.selenite.addedSlugs = [];
  if (!Array.isArray(state.selenite.commented)) state.selenite.commented = [];
  if (!state.seleniteTabId) state.seleniteTabId = null;
  if (!Array.isArray(state.log)) state.log = [];
}

function parseJsLiteral(source) {
  let i = 0;
  const n = source.length;
  const skipWs = () => {
    while (i < n && /\s/.test(source[i])) i += 1;
  };
  const readString = () => {
    const quote = source[i];
    i += 1;
    let out = '';
    while (i < n) {
      let ch = source[i];
      i += 1;
      if (ch === quote) return out;
      if (ch === '\\') {
        if (i >= n) break;
        const esc = source[i];
        i += 1;
        if (esc === 'n') out += '\n';
        else if (esc === 'r') out += '\r';
        else if (esc === 't') out += '\t';
        else if (esc === 'b') out += '\b';
        else if (esc === 'f') out += '\f';
        else if (esc === 'u') {
          const hex = source.slice(i, i + 4);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += String.fromCharCode(parseInt(hex, 16));
            i += 4;
          }
        } else if (esc === 'x') {
          const hex = source.slice(i, i + 2);
          if (/^[0-9a-fA-F]{2}$/.test(hex)) {
            out += String.fromCharCode(parseInt(hex, 16));
            i += 2;
          }
        } else out += esc;
      } else {
        out += ch;
      }
    }
    throw new Error('unterminated string');
  };
  const readNumber = () => {
    const match = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(source.slice(i));
    if (!match) throw new Error('bad number');
    i += match[0].length;
    return Number(match[0]);
  };
  const readValue = () => {
    skipWs();
    if (i >= n) throw new Error('unexpected end');
    const ch = source[i];
    if (ch === '{') {
      i += 1;
      const object = {};
      skipWs();
      if (source[i] === '}') {
        i += 1;
        return object;
      }
      while (i < n) {
        skipWs();
        let key;
        if (source[i] === '"' || source[i] === "'") key = readString();
        else {
          const match = /^[A-Za-z_$][\w$]*/.exec(source.slice(i));
          if (!match) throw new Error('bad key');
          key = match[0];
          i += key.length;
        }
        skipWs();
        if (source[i] !== ':') throw new Error('missing colon');
        i += 1;
        object[key] = readValue();
        skipWs();
        if (source[i] === ',') {
          i += 1;
          continue;
        }
        if (source[i] === '}') {
          i += 1;
          return object;
        }
        throw new Error('bad object');
      }
      throw new Error('unterminated object');
    }
    if (ch === '[') {
      i += 1;
      const array = [];
      skipWs();
      if (source[i] === ']') {
        i += 1;
        return array;
      }
      while (i < n) {
        array.push(readValue());
        skipWs();
        if (source[i] === ',') {
          i += 1;
          continue;
        }
        if (source[i] === ']') {
          i += 1;
          return array;
        }
        throw new Error('bad array');
      }
      throw new Error('unterminated array');
    }
    if (ch === '"' || ch === "'") return readString();
    if (ch === '-' || ch === '.' || (ch >= '0' && ch <= '9')) return readNumber();
    if (source.startsWith('true', i)) {
      i += 4;
      return true;
    }
    if (source.startsWith('false', i)) {
      i += 5;
      return false;
    }
    if (source.startsWith('null', i) || source.startsWith('undefined', i)) {
      i += source.startsWith('null', i) ? 4 : 9;
      return null;
    }
    throw new Error('bad value');
  };
  const value = readValue();
  skipWs();
  if (i !== n) throw new Error('trailing data');
  return value;
}

function findBalancedEnd(text, openIndex) {
  let depth = 0;
  let quote = null;
  let escape = false;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseObjectAfter(text, marker, validator) {
  if (!text) return null;
  let from = 0;
  for (let tries = 0; tries < 16; tries += 1) {
    const idx = text.indexOf(marker, from);
    if (idx < 0) return null;
    from = idx + marker.length;
    let start = from;
    while (start < text.length && /\s/.test(text[start])) start += 1;
    if (text[start] !== '{') continue;
    const end = findBalancedEnd(text, start);
    if (end < 0) continue;
    try {
      const object = parseJsLiteral(text.slice(start, end + 1));
      if (!validator || validator(object)) return object;
    } catch {
      // Try the next marker occurrence.
    }
  }
  return null;
}

function pickTitle(title) {
  if (!title) return 'Untitled';
  if (typeof title === 'string') return title;
  if (typeof title !== 'object') return String(title);
  return (
    title.user_preferred ||
    title.english ||
    title.romaji ||
    title.native ||
    title.userPreferred ||
    Object.values(title).find((value) => typeof value === 'string' && value) ||
    'Untitled'
  );
}

function parseDurationMinutes(value) {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'number' && Number.isFinite(value)) return value > 0 ? value : 0;
  const text = String(value).toLowerCase();
  const hours = /(\d+(?:\.\d+)?)\s*h/.exec(text);
  const minutes = /(\d+(?:\.\d+)?)\s*m/.exec(text);
  let total = (hours ? Number(hours[1]) * 60 : 0) + (minutes ? Number(minutes[1]) : 0);
  if (!total) {
    const plain = Number(text);
    if (Number.isFinite(plain)) total = plain;
  }
  return total > 0 ? total : 0;
}

function normalizeEpisodeMinutes(raw, fallbackMinutes) {
  const number = Number(raw);
  if (!Number.isFinite(number) || number <= 0) return fallbackMinutes || 24;
  // The list endpoint mixes seconds (TV: 1440) and minutes (movies: 108).
  return number > 300 ? number / 60 : number;
}

function compactWatchlistEntry(entry, folder) {
  const anime = (entry && entry.anime) || {};
  const slug = anime.anime_id || (entry && entry.animeId);
  if (!slug) return null;
  const format = anime.format || '';
  return {
    slug,
    title: pickTitle(anime.title),
    folder: (entry && entry.folder) || folder || '',
    episodesTotal: Number(anime.episodes) || 0,
    durationMin: parseDurationMinutes(anime.duration) || (String(format).toUpperCase() === 'MOVIE' ? 90 : 24),
    format,
    status: anime.status || '',
    subbed: anime.subbed,
    dubbed: anime.dubbed
  };
}

function addMapSet(map, slug, episode) {
  const number = Number(episode);
  if (!slug || !Number.isFinite(number)) return;
  let set = map.get(slug);
  if (!set) {
    set = new Set();
    map.set(slug, set);
  }
  set.add(number);
}

function mapToObject(map) {
  const out = {};
  for (const [slug, set] of map) {
    if (set && set.size) out[slug] = Array.from(set).sort((a, b) => a - b);
  }
  return out;
}

function countMapValues(map) {
  let total = 0;
  for (const set of map.values()) total += set ? set.size : 0;
  return total;
}

function parseWatchUrl(href) {
  if (!href) return null;
  try {
    const url = new URL(href, 'https://reanime.cz');
    if (url.hostname !== 'reanime.cz') return null;
    const match = /^\/watch\/([^/]+)\/?$/.exec(url.pathname);
    if (!match) return null;
    const slug = decodeURIComponent(match[1]);
    const rawEp = url.searchParams.get('ep');
    const ep = rawEp === null || rawEp === '' ? 1 : Number(rawEp);
    if (!Number.isFinite(ep)) return null;
    return { slug, ep };
  } catch {
    return null;
  }
}

function watchInfoMatches(info, target) {
  if (!info || !target) return false;
  const parsed = parseWatchUrl(info.href || info.path);
  return !!parsed && parsed.slug === target.slug && Number(parsed.ep) === Number(target.ep);
}

function buildWatchUrl(target) {
  const lang = target.lang === 'sub' ? 'sub' : 'dub';
  return `${WATCH_BASE}${encodeURIComponent(target.slug)}?ep=${encodeURIComponent(String(target.ep))}&lang=${lang}`;
}

function nextUtcMidnight() {
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0);
}

function resolveResetAt() {
  const parsed = state.today && state.today.resetAt ? Date.parse(state.today.resetAt) : NaN;
  if (Number.isFinite(parsed)) return parsed;
  return nextUtcMidnight();
}

function computeTargetFraction() {
  const watched = Number(state.rules && state.rules.watchedFraction);
  const base = Number.isFinite(watched) && watched > 0 ? watched : 0.5;
  return Math.min(0.95, Math.max(MIN_WATCH_FRACTION, base) + TARGET_MARGIN);
}

function computeTarget(duration) {
  return Math.max(0, Number(duration) || 0) * computeTargetFraction();
}

function eventAfter(event, startedAt) {
  const time = Date.parse(event && event.time);
  if (!Number.isFinite(time)) return true;
  return time >= Number(startedAt || 0) - 15000;
}

function eventKey(event) {
  return [
    event && event.time,
    event && event.reason,
    (event && event.anime && event.anime.slug) || '',
    event && event.episode !== undefined && event.episode !== null ? event.episode : '',
    event && event.delta !== undefined && event.delta !== null ? event.delta : ''
  ].join('|');
}

function isNewTargetEvent(target, event) {
  if (target && Array.isArray(target.baselineKeys)) {
    return !target.baselineKeys.includes(eventKey(event));
  }
  return eventAfter(event, target && (target.firstStartedAt || target.startedAt));
}

// --- Selenite farm ---------------------------------------------------------
// Runs beside the XP runner in its own hidden Re:ANIME tab. It does the
// actions the site pays Selenite for: first-time watchlist adds (up to the
// daily cap), ratings (up to the daily cap), and persistent comments on
// episodes from the watched list. Every reward is confirmed against the
// account history; skip events stop that lane instead of forcing it.

const SELENITE_COMMENT_TEMPLATES = [
  (t) => `Episode ${t.ep} of ${t.title} was a strong watch. The pacing and character moments really landed for me.`,
  (t) => `Just finished episode ${t.ep} of ${t.title}. That ending made the whole episode worth it.`,
  (t) => `${t.title} episode ${t.ep} had some great scenes and the story is moving in a good direction.`,
  (t) => `The writing in ${t.title} episode ${t.ep} stood out to me today. Solid pacing from start to finish.`,
  (t) => `Caught up to episode ${t.ep} of ${t.title}. The character work this episode was really well done.`,
  (t) => `Rewatching ${t.title} and episode ${t.ep} still hits the same way. Great episode overall.`,
  (t) => `Episode ${t.ep} of ${t.title} kept me hooked the whole way through. Looking forward to the next one.`,
  (t) => `${t.title} keeps getting better. Episode ${t.ep} had a nice balance of story and action.`,
  (t) => `Really enjoyed episode ${t.ep} of ${t.title}. The quieter moments made the episode for me.`,
  (t) => `Episode ${t.ep} of ${t.title} is one of the better ones so far. The direction was clean and focused.`,
  (t) => `Finished episode ${t.ep} of ${t.title} and I can see why people recommend this series.`,
  (t) => `Good episode of ${t.title}. Episode ${t.ep} moved things forward nicely without feeling rushed.`
];

const SELENITE_COMMENT_CLOSERS = [
  'Solid episode all around.',
  'Looking forward to the next one.',
  'The direction was clean and focused.',
  'It kept me engaged from start to finish.',
  'The quieter moments really stood out.',
  'This series keeps getting better.'
];

function seleniteDayKey() {
  return new Date().toISOString().slice(0, 10);
}

function eventFingerprint(event) {
  if (!event) return '';
  return [
    event.time || '',
    event.reason || '',
    (event.anime && event.anime.slug) || '',
    event.episode ?? '',
    event.delta ?? '',
    event.selenite ?? ''
  ].join('|');
}

function noteHistoryEvents(events) {
  if (!Array.isArray(events)) return;
  for (const event of events) {
    const key = eventFingerprint(event);
    if (key) seleniteRuntime.historyKeys.add(key);
  }
}

function summarizeSeleniteHistory(history, day) {
  const ratedSlugs = new Set();
  let adds = 0;
  let ratings = 0;
  let comments = 0;
  let watchlistLimitHit = false;
  let ratingLimitHit = false;
  let flagged = false;
  for (const event of Array.isArray(history) ? history : []) {
    if (!event || typeof event.reason !== 'string') continue;
    const reason = event.reason;
    const slug = event.anime && event.anime.slug;
    if ((reason === 'aura_anime_rate' || reason === 'aura_backfill_anime_rate') && slug) {
      ratedSlugs.add(slug);
    }
    const eventDay = String(event.time || '').slice(0, 10);
    if (eventDay !== day) continue;
    if (reason === 'aura_watchlist_add') adds += 1;
    else if (reason === 'aura_skip_watchlist_limit') watchlistLimitHit = true;
    else if (reason === 'aura_anime_rate') ratings += 1;
    else if (reason === 'aura_skip_rating_limit') ratingLimitHit = true;
    else if (reason === 'aura_anime_comment_post' || reason === 'aura_comment_post') comments += 1;
    else if (reason === 'aura_skip_flagged') flagged = true;
  }
  return { ratedSlugs, adds, ratings, comments, watchlistLimitHit, ratingLimitHit, flagged };
}

function applySeleniteFromHistory(history) {
  if (!state.selenite) state.selenite = defaultSelenite();
  const day = seleniteDayKey();
  const dayChanged = state.selenite.day !== day;
  const summary = summarizeSeleniteHistory(history, day);
  state.selenite.day = day;
  state.selenite.addsToday = summary.adds;
  state.selenite.ratingsToday = summary.ratings;
  state.selenite.commentsToday = summary.comments;
  state.selenite.watchlistLimitHit = dayChanged
    ? summary.watchlistLimitHit
    : state.selenite.watchlistLimitHit || summary.watchlistLimitHit;
  state.selenite.ratingLimitHit = dayChanged
    ? summary.ratingLimitHit
    : state.selenite.ratingLimitHit || summary.ratingLimitHit;
  state.selenite.flagged = dayChanged
    ? summary.flagged
    : state.selenite.flagged || summary.flagged;
  if (dayChanged) {
    state.selenite.addExhausted = false;
    state.selenite.ratingsExhausted = false;
    state.selenite.missingRewardStreak = 0;
    seleniteRuntime.searchOffset = 0;
    seleniteRuntime.addQueue = [];
    seleniteRuntime.rateCursor = 0;
    seleniteRuntime.rateFailed = new Set();
  }
  state.selenite.addsCap = Number(state.rules && state.rules.watchlistSelenitePerDay) || 10;
  state.selenite.ratingsCap = Number(state.rules && state.rules.ratingSelenitePerDay) || 10;
  seleniteRuntime.ratedSlugs = summary.ratedSlugs;
  seleniteRuntime.history = history;
  noteHistoryEvents(history);
  if (!seleniteRuntime.recentAdds || !seleniteRuntime.recentAdds.size) {
    seleniteRuntime.recentAdds = new Set(state.selenite.addedSlugs || []);
  }
}

async function getSeleniteTab() {
  if (!state.seleniteTabId) return null;
  try {
    const tab = await chrome.tabs.get(state.seleniteTabId);
    return tab || null;
  } catch {
    return null;
  }
}

async function ensureSeleniteTab() {
  let tab = await getSeleniteTab();
  if (tab) {
    if (!String(tab.url || '').startsWith('https://reanime.cz/')) {
      try {
        await chrome.tabs.update(tab.id, { url: RUNNER_URL });
      } catch {}
      try {
        await waitForRunnerReady(tab.id, 15000);
      } catch {}
    }
    return tab;
  }
  tab = await chrome.tabs.create({ url: RUNNER_URL, active: false });
  state.seleniteTabId = tab.id;
  try {
    await chrome.tabs.update(tab.id, { muted: true });
  } catch {}
  await persist();
  try {
    await waitForRunnerReady(tab.id, 20000);
  } catch {}
  return tab;
}

async function closeSeleniteTab() {
  const id = state.seleniteTabId;
  state.seleniteTabId = null;
  if (!id) return;
  expectedClose.add(id);
  try {
    await chrome.tabs.remove(id);
  } catch {}
  setTimeout(() => expectedClose.delete(id), 5000);
}

function stopSeleniteTimer() {
  if (seleniteKickTimer) {
    clearTimeout(seleniteKickTimer);
    seleniteKickTimer = null;
  }
}

function scheduleSeleniteKick(delay, replace = true) {
  if (!state.running || !state.selenite || !state.selenite.active) return;
  if (!replace && seleniteKickTimer) return;
  stopSeleniteTimer();
  seleniteKickTimer = setTimeout(() => {
    seleniteKickTimer = null;
    seleniteTick().catch(() => {});
  }, Math.max(0, Number(delay) || 0));
}

function kickSeleniteSoon(delay = 0) {
  scheduleSeleniteKick(delay, false);
}

function startSeleniteFarm() {
  if (!state.selenite) state.selenite = defaultSelenite();
  state.selenite.enabled = true;
  if (!state.selenite.active) {
    state.selenite.active = true;
    state.selenite.runEarned = 0;
    state.selenite.missingRewardStreak = 0;
  }
  seleniteRuntime.backoffUntil = 0;
  kickSeleniteSoon(300);
}

async function loadSeleniteContext(force = false) {
  const day = seleniteDayKey();
  if (!force && seleniteRuntime.ready && state.selenite && state.selenite.day === day) return;
  await ensureSeleniteTab();
  const user = await fetchUserOrThrow(seleniteFetch);
  if (!state.account) state.account = {};
  state.account = {
    ...state.account,
    id: user.id || state.account.id || '',
    username: user.username || state.account.username || '',
    name: user.displayName || user.name || state.account.name || user.username || ''
  };
  const xpInfo = await fetchXpInfoSafe(seleniteFetch);
  if (xpInfo) applyXpInfo(xpInfo, user);
  const history = await fetchHistoryAll(seleniteFetch);
  let pool = [];
  if (session.ready && Array.isArray(session.pool) && session.pool.length) {
    pool = session.pool;
  } else {
    const watched = await fetchWatchedPool(seleniteFetch);
    const cont = await fetchContinuePool(seleniteFetch);
    const bySlug = new Map();
    for (const item of watched.items) bySlug.set(item.slug, item);
    for (const item of cont) if (!bySlug.has(item.slug)) bySlug.set(item.slug, item);
    pool = Array.from(bySlug.values());
  }
  seleniteRuntime.pool = pool;
  seleniteRuntime.episodeCache = seleniteRuntime.episodeCache || new Map();
  seleniteRuntime.ready = true;
  seleniteRuntime.lastBalanceRefreshAt = Date.now();
  if (!seleniteRuntime.recentAdds || !seleniteRuntime.recentAdds.size) {
    seleniteRuntime.recentAdds = new Set((state.selenite && state.selenite.addedSlugs) || []);
  }
  applySeleniteFromHistory(history);
  await persist();
}

async function refreshSeleniteBalance() {
  try {
    const info = await fetchXpInfoSafe(seleniteFetch);
    if (info) {
      applyXpInfo(info, state.account || null);
      seleniteRuntime.lastBalanceRefreshAt = Date.now();
      await persist();
    }
  } catch {}
}

async function verifyNewSeleniteEvents(creditReasons, skipReasons = []) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const events = await fetchHistoryRecentEvents(seleniteFetch);
    if (Array.isArray(events)) {
      const fresh = [];
      for (const event of events) {
        const key = eventFingerprint(event);
        if (key && !seleniteRuntime.historyKeys.has(key)) fresh.push(event);
      }
      noteHistoryEvents(events);
      if (fresh.length) {
        const skip = fresh.find((event) => String(event.reason || '').startsWith('aura_skip_'));
        if (skip) return { credited: false, skip: true, event: skip, events: fresh };
        const credit = fresh.find((event) => creditReasons.includes(event.reason));
        if (credit) return { credited: true, event: credit, events: fresh };
      }
    }
    if (attempt === 0) await sleep(450);
  }
  return { credited: false, skip: false, event: null, events: [] };
}

function rememberAddedSlug(slug) {
  if (!slug) return;
  if (!state.selenite.addedSlugs) state.selenite.addedSlugs = [];
  if (!state.selenite.addedSlugs.includes(slug)) state.selenite.addedSlugs.unshift(slug);
  if (state.selenite.addedSlugs.length > SELENITE_RECENT_ADDS_MAX) {
    state.selenite.addedSlugs.length = SELENITE_RECENT_ADDS_MAX;
  }
  seleniteRuntime.recentAdds.add(slug);
}

function rememberCommentedKey(key) {
  if (!key) return;
  if (!state.selenite.commented) state.selenite.commented = [];
  if (!state.selenite.commented.includes(key)) state.selenite.commented.push(key);
  if (state.selenite.commented.length > SELENITE_RECENT_COMMENTS_MAX) {
    state.selenite.commented.splice(0, state.selenite.commented.length - SELENITE_RECENT_COMMENTS_MAX);
  }
}

function bumpPlanningSource() {
  if (state.source && Number.isFinite(Number(state.source.planning))) {
    state.source.planning = Number(state.source.planning) + 1;
  }
}

async function seleniteNextUnlistedCandidate() {
  if (!seleniteRuntime.recentAdds) seleniteRuntime.recentAdds = new Set();
  for (let guard = 0; guard < 10; guard += 1) {
    while (seleniteRuntime.addQueue.length) {
      const item = seleniteRuntime.addQueue.shift();
      if (!item || !item.anime_id) continue;
      if (item.folder) continue;
      if (seleniteRuntime.recentAdds.has(item.anime_id)) continue;
      return item;
    }
    const offset = seleniteRuntime.searchOffset;
    if (offset > 9000) return null;
    const res = await seleniteFetch(`/api/v1/search?limit=50&offset=${offset}&sort=popularity_desc`);
    if (res.status === 401) throw new AuthError();
    if (res.status === 429) {
      seleniteRuntime.backoffUntil = Date.now() + 60000;
      throw new Error('Catalog rate limited');
    }
    if (!res.ok) throw new Error(`Catalog search failed (${res.status})`);
    let body;
    try {
      body = JSON.parse(res.text);
    } catch {
      throw new Error('Catalog response was not JSON');
    }
    const results = Array.isArray(body.results) ? body.results : [];
    const nextOffset = offset + results.length;
    seleniteRuntime.searchOffset = nextOffset;
    for (const item of results) {
      if (item && item.anime_id && !item.folder) seleniteRuntime.addQueue.push(item);
    }
    if (seleniteRuntime.addQueue.length) continue;
    if (!results.length || nextOffset >= (Number(body.total) || 0)) return null;
  }
  return null;
}

async function seleniteDoAdd() {
  if (!state.selenite || state.selenite.watchlistLimitHit || state.selenite.addExhausted) {
    return { status: 'limit' };
  }
  if ((Number(state.selenite.addsToday) || 0) >= (Number(state.selenite.addsCap) || 10)) {
    return { status: 'limit' };
  }
  const item = await seleniteNextUnlistedCandidate();
  if (!item) {
    state.selenite.addExhausted = true;
    return { status: 'exhausted' };
  }
  const title = pickTitle(item.title) || item.anime_id;
  const res = await seleniteFetch('/api/v1/watchlist', {
    method: 'POST',
    body: { animeId: item.anime_id, folder: 'PLANNING' }
  });
  if (res.status === 401) throw new AuthError();
  if (res.status === 429) {
    seleniteRuntime.backoffUntil = Date.now() + 60000;
    return { status: 'backoff' };
  }
  if (!res.ok) {
    let msg = `Watchlist add failed (${res.status})`;
    try {
      const body = JSON.parse(res.text);
      msg = (body && (body.error || body.reason)) || msg;
    } catch {}
    state.selenite.lastError = msg;
    logLine(`Selenite add skipped: ${msg}`);
    rememberAddedSlug(item.anime_id);
    await persist();
    return { status: 'error' };
  }
  rememberAddedSlug(item.anime_id);
  const check = await verifyNewSeleniteEvents(['aura_watchlist_add'], ['aura_skip_watchlist_limit']);
  if (check.skip) {
    state.selenite.watchlistLimitHit = true;
    state.selenite.lastAction = `Added ${title} (no reward)`;
    state.selenite.lastActionAt = Date.now();
    state.selenite.lastError = 'Watchlist daily Selenite limit reached.';
    bumpPlanningSource();
    logLine('Selenite watchlist limit reached.');
    await persist();
    return { status: 'limit' };
  }
  if (check.credited) {
    state.selenite.addsToday = (Number(state.selenite.addsToday) || 0) + 1;
    state.selenite.runEarned = (Number(state.selenite.runEarned) || 0) + 1;
    state.selenite.available = (Number(state.selenite.available) || 0) + 1;
    state.selenite.aura = (Number(state.selenite.aura) || 0) + 1;
    state.selenite.lastAction = `Added ${title} to Planning`;
    state.selenite.lastActionAt = Date.now();
    state.selenite.lastError = null;
    bumpPlanningSource();
    logLine(`Selenite +1: watchlist add — ${title}.`);
    await persist();
    return { status: 'ok' };
  }
  state.selenite.addsToday = (Number(state.selenite.addsToday) || 0) + 1;
  state.selenite.lastAction = `Added ${title} (no reward)`;
  state.selenite.lastActionAt = Date.now();
  bumpPlanningSource();
  logLine(`Selenite add saved without reward: ${title}.`);
  await persist();
  return { status: 'no_reward' };
}

async function seleniteDoRate() {
  if (!state.selenite || state.selenite.ratingLimitHit || state.selenite.ratingsExhausted) {
    return { status: 'limit' };
  }
  if ((Number(state.selenite.ratingsToday) || 0) >= (Number(state.selenite.ratingsCap) || 10)) {
    return { status: 'limit' };
  }
  const pool = seleniteRuntime.pool || [];
  if (!pool.length) return { status: 'exhausted' };
  let series = null;
  let ratingInfo = null;
  const attempts = Math.min(pool.length, 25);
  for (let tries = 0; tries < attempts; tries += 1) {
    if (!pool.length) break;
    const candidate = pool[seleniteRuntime.rateCursor % pool.length];
    seleniteRuntime.rateCursor = (seleniteRuntime.rateCursor + 1) % pool.length;
    if (!candidate || !candidate.slug) continue;
    if (seleniteRuntime.ratedSlugs.has(candidate.slug)) continue;
    if (seleniteRuntime.rateFailed.has(candidate.slug)) continue;
    const rRes = await seleniteFetch(`/api/v1/anime/${encodeURIComponent(candidate.slug)}/rating`);
    if (rRes.status === 401) throw new AuthError();
    if (rRes.status === 429) {
      seleniteRuntime.backoffUntil = Date.now() + 60000;
      return { status: 'backoff' };
    }
    if (!rRes.ok) {
      seleniteRuntime.rateFailed.add(candidate.slug);
      continue;
    }
    let info = {};
    try {
      info = JSON.parse(rRes.text);
    } catch {}
    if (Number(info.userScore) > 0) {
      seleniteRuntime.ratedSlugs.add(candidate.slug);
      continue;
    }
    series = candidate;
    ratingInfo = info;
    break;
  }
  if (!series) return { status: 'exhausted' };
  const title = series.title || series.slug;
  const avg = Number(ratingInfo && ratingInfo.average);
  const score = Number.isFinite(avg) && avg > 0 ? Math.max(6, Math.min(9, Math.round(avg))) : 8;
  const res = await seleniteFetch(`/api/v1/anime/${encodeURIComponent(series.slug)}/rate`, {
    method: 'POST',
    body: { score }
  });
  if (res.status === 401) throw new AuthError();
  if (res.status === 429) {
    seleniteRuntime.backoffUntil = Date.now() + 60000;
    return { status: 'backoff' };
  }
  if (!res.ok) {
    let msg = `Rating failed (${res.status})`;
    try {
      const body = JSON.parse(res.text);
      msg = (body && (body.error || body.reason)) || msg;
    } catch {}
    seleniteRuntime.rateFailed.add(series.slug);
    state.selenite.lastError = msg;
    logLine(`Selenite rating skipped: ${msg}`);
    await persist();
    return { status: 'error' };
  }
  seleniteRuntime.ratedSlugs.add(series.slug);
  const check = await verifyNewSeleniteEvents(['aura_anime_rate'], ['aura_skip_rating_limit']);
  if (check.skip) {
    state.selenite.ratingLimitHit = true;
    state.selenite.lastAction = `Rated ${title} ${score}/10 (no reward)`;
    state.selenite.lastActionAt = Date.now();
    state.selenite.lastError = 'Rating daily Selenite limit reached.';
    logLine('Selenite rating limit reached.');
    await persist();
    return { status: 'limit' };
  }
  if (check.credited) {
    state.selenite.ratingsToday = (Number(state.selenite.ratingsToday) || 0) + 1;
    state.selenite.runEarned = (Number(state.selenite.runEarned) || 0) + 1;
    state.selenite.available = (Number(state.selenite.available) || 0) + 1;
    state.selenite.aura = (Number(state.selenite.aura) || 0) + 1;
    state.selenite.lastAction = `Rated ${title} ${score}/10`;
    state.selenite.lastActionAt = Date.now();
    state.selenite.lastError = null;
    logLine(`Selenite +1: rated ${title} ${score}/10.`);
    await persist();
    return { status: 'ok' };
  }
  state.selenite.ratingsToday = (Number(state.selenite.ratingsToday) || 0) + 1;
  state.selenite.lastAction = `Rated ${title} ${score}/10 (no reward)`;
  state.selenite.lastActionAt = Date.now();
  logLine(`Selenite rating saved without reward: ${title}.`);
  await persist();
  return { status: 'no_reward' };
}

function commentHash(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function buildSeleniteComment(target) {
  const title = String((target && target.title) || 'this series').replace(/\s+/g, ' ').trim();
  const ep = Number(target && target.ep) || 1;
  const key = `${(target && target.slug) || title}:${ep}`;
  const template = SELENITE_COMMENT_TEMPLATES[commentHash(key) % SELENITE_COMMENT_TEMPLATES.length];
  const closer = SELENITE_COMMENT_CLOSERS[commentHash(`${key}:closer`) % SELENITE_COMMENT_CLOSERS.length];
  return `${template({ title, ep })} ${closer}`;
}

function commentListHasMine(comments) {
  const me = String((state.account && state.account.username) || '').toLowerCase();
  if (!me) return false;
  const stack = Array.isArray(comments) ? [...comments] : [];
  let guard = 0;
  while (stack.length && guard < 200) {
    guard += 1;
    const comment = stack.pop();
    if (!comment) continue;
    const author = String(comment.author || comment.username || '').toLowerCase();
    if (author && author === me) return true;
    if (Array.isArray(comment.replies)) {
      for (const reply of comment.replies) stack.push(reply);
    }
  }
  return false;
}

async function seleniteHasOwnComment(target) {
  const res = await seleniteFetch(
    `/api/v1/anime/comments/${encodeURIComponent(target.slug)}/${encodeURIComponent(target.ep)}?page=1&sort=new`
  );
  if (res.status === 401) throw new AuthError();
  if (!res.ok) return false;
  let body;
  try {
    body = JSON.parse(res.text);
  } catch {
    return false;
  }
  return commentListHasMine(Array.isArray(body.comments) ? body.comments : []);
}

async function fetchSeriesEpisodes(series, fetcher = rnFetch) {
  const result = await fetcher(
    `/api/v1/anime/${encodeURIComponent(series.slug)}/episodes?limit=2000&offset=0`
  );
  if (result.status === 401) throw new AuthError();
  if (!result.ok) throw new Error(`Episode list failed (${result.status})`);
  let body;
  try {
    body = JSON.parse(result.text);
  } catch {
    throw new Error('Episode list was not JSON');
  }
  return (Array.isArray(body.data) ? body.data : [])
    .map((episode) => ({
      number: Number(episode.episode_number),
      title: episode.title || '',
      playable: episode.playable !== false,
      durationMin: normalizeEpisodeMinutes(episode.duration, series.durationMin),
      subbed: episode.subbed,
      dubbed: episode.dubbed,
      isRecap: !!episode.is_recap,
      isFiller: !!episode.is_filler
    }))
    .filter((episode) => Number.isFinite(episode.number) && episode.playable)
    .sort((a, b) => a.number - b.number);
}

async function seleniteEpisodesFor(series) {
  const cached = seleniteRuntime.episodeCache.get(series.slug);
  if (cached) return cached;
  const episodes = await fetchSeriesEpisodes(series, seleniteFetch);
  seleniteRuntime.episodeCache.set(series.slug, episodes);
  return episodes;
}

async function fillSeleniteCommentQueue() {
  if (seleniteRuntime.commentQueue.length) return true;
  const pool = seleniteRuntime.pool || [];
  while (seleniteRuntime.commentSeriesCursor < pool.length) {
    const series = pool[seleniteRuntime.commentSeriesCursor];
    seleniteRuntime.commentSeriesCursor += 1;
    if (!series || !series.slug) continue;
    let episodes;
    try {
      episodes = await seleniteEpisodesFor(series);
    } catch (error) {
      if (error instanceof AuthError) throw error;
      logLine(`Selenite: could not read ${series.title || series.slug}: ${shortError(error)}`);
      continue;
    }
    for (const episode of episodes) {
      const number = Number(episode.number);
      if (!Number.isFinite(number) || number <= 0) continue;
      seleniteRuntime.commentQueue.push({
        slug: series.slug,
        title: series.title || series.slug,
        ep: number,
        episodeTitle: episode.title || ''
      });
    }
    if (seleniteRuntime.commentQueue.length) return true;
  }
  return false;
}

async function seleniteDoComment() {
  if (!state.selenite || state.selenite.flagged || state.selenite.commentsExhausted) {
    return { status: 'empty' };
  }
  if (!(await fillSeleniteCommentQueue())) {
    state.selenite.commentsExhausted = true;
    logLine('Selenite: every episode in the watched list has a comment.');
    await persist();
    return { status: 'empty' };
  }
  let skipped = 0;
  while (seleniteRuntime.commentQueue.length && skipped < 15) {
    const target = seleniteRuntime.commentQueue.shift();
    const key = `${target.slug}:${target.ep}`;
    if (state.selenite.commented.includes(key)) continue;
    let hasOwn = false;
    try {
      hasOwn = await seleniteHasOwnComment(target);
    } catch (error) {
      if (error instanceof AuthError) throw error;
      hasOwn = false;
    }
    if (hasOwn) {
      rememberCommentedKey(key);
      skipped += 1;
      continue;
    }
    const content = buildSeleniteComment(target);
    const minimum = Math.max(20, Number(state.rules && state.rules.minCommentChars) || 20);
    if (content.length < minimum) {
      skipped += 1;
      continue;
    }
    const res = await seleniteFetch('/api/v1/anime/comment', {
      method: 'POST',
      body: {
        anime: target.slug,
        ep: Number(target.ep),
        content,
        spoiller: false
      }
    });
    if (res.status === 401) throw new AuthError();
    if (res.status === 429) {
      seleniteRuntime.backoffUntil = Date.now() + 60000;
      seleniteRuntime.commentQueue.unshift(target);
      return { status: 'backoff' };
    }
    if (!res.ok) {
      let msg = `Comment failed (${res.status})`;
      try {
        const body = JSON.parse(res.text);
        msg = (body && (body.error || body.reason)) || msg;
      } catch {}
      state.selenite.lastError = msg;
      logLine(`Selenite comment skipped: ${msg}`);
      await persist();
      return { status: 'error' };
    }
    rememberCommentedKey(key);
    const check = await verifyNewSeleniteEvents(
      ['aura_anime_comment_post', 'aura_comment_post'],
      ['aura_skip_flagged', 'aura_skip_comment_limit']
    );
    if (check.skip) {
      if (check.event && check.event.reason === 'aura_skip_flagged') {
        state.selenite.flagged = true;
        state.selenite.lastError = 'Comments paused: the account is flagged for Selenite.';
        logLine('Selenite comments paused — account flagged.');
      } else {
        state.selenite.commentsExhausted = true;
        state.selenite.lastError = 'Comment Selenite limit reached.';
        logLine('Selenite comments stopped — site skip event.');
      }
      await persist();
      return { status: 'flagged' };
    }
    if (check.credited) {
      state.selenite.commentsToday = (Number(state.selenite.commentsToday) || 0) + 1;
      state.selenite.runEarned = (Number(state.selenite.runEarned) || 0) + 1;
      state.selenite.available = (Number(state.selenite.available) || 0) + 1;
      state.selenite.aura = (Number(state.selenite.aura) || 0) + 1;
      state.selenite.missingRewardStreak = 0;
      state.selenite.lastAction = `Commented on ${target.title} ep ${target.ep}`;
      state.selenite.lastActionAt = Date.now();
      state.selenite.lastError = null;
      logLine(`Selenite +1: comment on ${target.title} ep ${target.ep}.`);
      await persist();
      return { status: 'posted' };
    }
    state.selenite.missingRewardStreak = (Number(state.selenite.missingRewardStreak) || 0) + 1;
    state.selenite.lastAction = `Commented on ${target.title} ep ${target.ep} (unconfirmed)`;
    state.selenite.lastActionAt = Date.now();
    if (state.selenite.missingRewardStreak >= 3) {
      state.selenite.flagged = true;
      state.selenite.lastError = 'Comments are not paying Selenite — paused.';
      logLine('Selenite comments paused — no reward returned.');
    }
    await persist();
    return { status: 'posted' };
  }
  return { status: skipped ? 'skipped' : 'empty' };
}

function shouldKeepFarmingSelenite() {
  const sel = state.selenite;
  if (!sel || !sel.active) return false;
  if (!sel.commentsExhausted && !sel.flagged) return true;
  if (!sel.watchlistLimitHit && !sel.addExhausted && (Number(sel.addsToday) || 0) < (Number(sel.addsCap) || 10)) return true;
  if (!sel.ratingLimitHit && !sel.ratingsExhausted && (Number(sel.ratingsToday) || 0) < (Number(sel.ratingsCap) || 10)) return true;
  return false;
}

async function seleniteTick() {
  if (!state.running || !state.selenite || !state.selenite.active) return;
  if (seleniteRuntime.busy) return;
  if (['awaiting_login', 'idle', 'error', 'done'].includes(state.phase)) return;
  seleniteRuntime.busy = true;
  let nextDelay = 15000;
  try {
    const now = Date.now();
    if (now < seleniteRuntime.backoffUntil) {
      nextDelay = seleniteRuntime.backoffUntil - now + 250;
      return;
    }
    await loadSeleniteContext(false);
    if (!state.running || !state.selenite.active) return;
    if (Date.now() - seleniteRuntime.lastBalanceRefreshAt > SELENITE_BALANCE_REFRESH_MS) {
      await refreshSeleniteBalance();
      if (!state.running || !state.selenite.active) return;
    }
    const sel = state.selenite;
    if (!sel.watchlistLimitHit && !sel.addExhausted && (Number(sel.addsToday) || 0) < (Number(sel.addsCap) || 10)) {
      const added = await seleniteDoAdd();
      if (added.status === 'backoff') {
        nextDelay = Math.max(1000, seleniteRuntime.backoffUntil - Date.now() + 250);
        return;
      }
      if (added.status === 'error') {
        nextDelay = 2500;
        return;
      }
      if (added.status === 'exhausted') {
        await persist();
      } else if (added.status !== 'limit') {
        nextDelay = SELENITE_ACTION_GAP_MS;
        return;
      }
    }
    if (!sel.ratingLimitHit && !sel.ratingsExhausted && (Number(sel.ratingsToday) || 0) < (Number(sel.ratingsCap) || 10)) {
      const rated = await seleniteDoRate();
      if (rated.status === 'backoff') {
        nextDelay = Math.max(1000, seleniteRuntime.backoffUntil - Date.now() + 250);
        return;
      }
      if (rated.status === 'error') {
        nextDelay = 2500;
        return;
      }
      if (rated.status === 'exhausted') {
        sel.ratingsExhausted = true;
        await persist();
      } else if (rated.status !== 'limit') {
        nextDelay = SELENITE_ACTION_GAP_MS;
        return;
      }
    }
    if (!sel.flagged && !sel.commentsExhausted) {
      const lastComment = Number(sel.lastCommentAt) || 0;
      const wait = lastComment + SELENITE_COMMENT_MIN_DELAY_MS - Date.now();
      if (wait > 0) {
        nextDelay = wait;
        return;
      }
      const commented = await seleniteDoComment();
      if (commented.status === 'posted') {
        sel.lastCommentAt = Date.now();
        nextDelay = SELENITE_COMMENT_MIN_DELAY_MS + Math.floor(Math.random() * SELENITE_COMMENT_JITTER_MS);
        return;
      }
      if (commented.status === 'flagged') {
        nextDelay = 30000;
        return;
      }
      if (commented.status === 'backoff') {
        nextDelay = Math.max(1000, seleniteRuntime.backoffUntil - Date.now() + 250);
        return;
      }
      if (commented.status === 'skipped') {
        nextDelay = 400;
        return;
      }
      if (commented.status === 'error') {
        nextDelay = 5000;
        return;
      }
    }
    if (state.phase === 'selenite') {
      if (!shouldKeepFarmingSelenite()) {
        await enterDone('Watched list cleared — Selenite farm complete.');
        return;
      }
      nextDelay = 30000;
      return;
    }
    if (state.phase === 'waiting_reset') {
      nextDelay = 60000;
      return;
    }
    nextDelay = 15000;
  } catch (error) {
    if (error instanceof AuthError) {
      state.selenite.lastError = 'Sign in to keep farming Selenite.';
      seleniteRuntime.backoffUntil = Date.now() + 60000;
      await closeSeleniteTab();
      nextDelay = 60000;
    } else if (Date.now() < seleniteRuntime.backoffUntil) {
      nextDelay = seleniteRuntime.backoffUntil - Date.now() + 250;
    } else {
      state.selenite.lastError = shortError(error);
      logLine(`Selenite: ${shortError(error)}`);
      nextDelay = 12000;
    }
    await persist();
  } finally {
    seleniteRuntime.busy = false;
    if (state.running && state.selenite && state.selenite.active) {
      scheduleSeleniteKick(nextDelay, true);
    }
  }
}

async function getRunnerTab() {
  if (!state.runnerTabId) return null;
  try {
    const tab = await chrome.tabs.get(state.runnerTabId);
    return tab || null;
  } catch {
    return null;
  }
}

async function ensureRunnerTab(active = true) {
  let tab = await getRunnerTab();
  if (tab) {
    if (!String(tab.url || '').startsWith('https://reanime.cz/')) {
      pageReadyCache.delete(tab.id);
      try {
        await chrome.tabs.update(tab.id, { url: RUNNER_URL });
      } catch {}
    }
    if (active) {
      try {
        await chrome.tabs.update(tab.id, { active: true });
      } catch {}
    }
    return tab;
  }
  tab = await chrome.tabs.create({ url: RUNNER_URL, active: !!active });
  state.runnerTabId = tab.id;
  persist();
  return tab;
}

async function closeRunnerTab() {
  const id = state.runnerTabId;
  state.runnerTabId = null;
  if (!id) return;
  expectedClose.add(id);
  try {
    await chrome.tabs.remove(id);
  } catch {}
  setTimeout(() => expectedClose.delete(id), 5000);
}

async function waitForRunnerReady(tabId, timeoutMs = 25000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const result = await chrome.tabs.sendMessage(tabId, { type: 'RN_PING' });
      if (result && result.ok) return result;
    } catch {}
    await sleep(250);
  }
  throw new Error('The Re:ANIME tab did not respond');
}

function resolvePageWaiters(tabId, info) {
  for (const waiter of [...pageWaiters]) {
    if (waiter.tabId !== tabId) continue;
    if (info.ts < waiter.minTs) continue;
    if (waiter.pred && !waiter.pred(info)) continue;
    clearTimeout(waiter.timer);
    pageWaiters = pageWaiters.filter((item) => item !== waiter);
    waiter.resolve(info);
  }
}

function waitForPageReady(tabId, pred, timeoutMs = PAGE_READY_TIMEOUT_MS, minTs = 0) {
  const cached = pageReadyCache.get(tabId);
  if (cached && cached.ts >= minTs && (!pred || pred(cached))) return Promise.resolve(cached);
  return new Promise((resolve, reject) => {
    const waiter = { tabId, pred, minTs, resolve, reject, timer: null };
    waiter.timer = setTimeout(() => {
      pageWaiters = pageWaiters.filter((item) => item !== waiter);
      reject(new Error('Timed out waiting for the Re:ANIME page'));
    }, timeoutMs);
    pageWaiters.push(waiter);
  });
}

async function navigateRunnerTo(url) {
  const tabId = state.runnerTabId;
  if (!tabId) throw new Error('No Re:ANIME tab open');
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new Error('Re:ANIME tab was closed');
  pageReadyCache.delete(tabId);
  lastFlix = null;
  await chrome.tabs.update(tabId, { url });
}

async function sendToRunner(message) {
  const tabId = state.runnerTabId;
  if (!tabId) return undefined;
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch {
    return undefined;
  }
}

async function rnFetchOn(tabId, path, options = {}, attempts = 4) {
  if (!tabId) throw new Error('No Re:ANIME tab open');
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const result = await chrome.tabs.sendMessage(tabId, {
        type: 'RN_FETCH',
        path,
        method: options.method || 'GET',
        accept: options.accept || 'application/json',
        body: options.body
      });
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await sleep(attempts > 4 ? 300 : 250);
  }
  throw new Error(`Re:ANIME did not answer${lastError ? `: ${shortError(lastError)}` : ''}`);
}

async function rnFetch(path, options = {}) {
  return rnFetchOn(state.runnerTabId, path, options, 4);
}

async function seleniteFetch(path, options = {}) {
  const tab = await ensureSeleniteTab();
  return rnFetchOn(tab.id, path, options, 8);
}

async function fetchUserOrThrow(fetcher = rnFetch) {
  const result = await fetcher('/api/v1/user');
  if (result.status === 401) throw new AuthError();
  if (!result.ok) throw new Error(`Account check failed (${result.status})`);
  let body;
  try {
    body = JSON.parse(result.text);
  } catch {
    throw new Error('Account response was not JSON');
  }
  const user = body && body.user;
  if (!user) throw new AuthError();
  return user;
}

async function fetchXpInfoSafe(fetcher = rnFetch) {
  try {
    const result = await fetcher('/xp', { accept: 'text/html,application/xhtml+xml' });
    let rules = null;
    let today = null;
    let level = null;
    let selenite = null;
    if (result.ok && result.text) {
      rules = parseObjectAfter(
        result.text,
        'rules:',
        (object) => object && 'episodeFull' in object && 'episodesMaxPerDay' in object
      );
      today = parseObjectAfter(
        result.text,
        'today:',
        (object) => object && typeof object.day === 'string'
      );
      level = parseObjectAfter(
        result.text,
        'level:',
        (object) => object && typeof object.level === 'number'
      );
      selenite = parseObjectAfter(
        result.text,
        'selenite:',
        (object) => object && ('available' in object || 'aura' in object)
      );
    }
    if (!level) {
      const username = state.account && state.account.username;
      if (username) {
        const publicXp = await fetcher(`/api/v1/public/${encodeURIComponent(username)}/xp`);
        if (publicXp.ok) {
          try {
            const parsed = JSON.parse(publicXp.text);
            if (parsed && typeof parsed.level === 'number') level = parsed;
          } catch {}
        }
      }
    }
    if (!rules) rules = { ...DEFAULT_RULES, ...(state.rules || {}) };
    if (!today) today = state.today || null;
    return { rules, today, level, selenite };
  } catch {
    return null;
  }
}

function applyXpInfo(info, user) {
  if (!info) return;
  if (info.rules) state.rules = { ...DEFAULT_RULES, ...info.rules };
  const multiplier = Number(state.rules.displayMultiplier) || 100;
  const previous = state.account || {};
  const level = (info && info.level) || {};
  const rawXp = Number(level.xp);
  const usableXp = Number.isFinite(rawXp) ? rawXp : previous.xpRaw;
  state.account = {
    ...previous,
    username: (user && user.username) || previous.username || '',
    name: (user && (user.displayName || user.name || user.username)) || previous.name || previous.username || '',
    level: Number.isFinite(Number(level.level)) ? Number(level.level) : previous.level,
    maxLevel: Number.isFinite(Number(level.maxLevel)) ? Number(level.maxLevel) : previous.maxLevel || 100,
    xpRaw: Number.isFinite(usableXp) ? usableXp : 0,
    xpTotal: Number.isFinite(usableXp) ? usableXp * multiplier : Number(previous.xpTotal) || 0,
    xpIntoLevelRaw: Number.isFinite(Number(level.xpIntoLevel))
      ? Number(level.xpIntoLevel)
      : Number(previous.xpIntoLevelRaw) || 0,
    xpLevelCostRaw: Number.isFinite(Number(level.xpLevelCost))
      ? Number(level.xpLevelCost)
      : Number(previous.xpLevelCostRaw) || 1,
    streakDays: Number.isFinite(Number(level.streakDays))
      ? Number(level.streakDays)
      : Number(previous.streakDays) || 0,
    bestStreak: Number.isFinite(Number(level.bestStreak))
      ? Number(level.bestStreak)
      : Number(previous.bestStreak) || 0,
    multiplier
  };
  if (info.today) state.today = info.today;
  if (info.selenite) {
    if (!state.selenite) state.selenite = defaultSelenite();
    for (const key of ['available', 'aura', 'spent']) {
      const value = Number(info.selenite[key]);
      if (Number.isFinite(value)) state.selenite[key] = value;
    }
  }
}

async function fetchHistoryAll(fetcher = rnFetch) {
  const all = [];
  let before = new Date().toISOString();
  let lastBefore = '';
  for (let page = 0; page < MAX_HISTORY_PAGES; page += 1) {
    const result = await fetcher(
      `/api/v1/user/xp/history?before=${encodeURIComponent(before)}`
    );
    if (result.status === 401) throw new AuthError();
    if (!result.ok) throw new Error(`XP history failed (${result.status})`);
    let body;
    try {
      body = JSON.parse(result.text);
    } catch {
      throw new Error('XP history response was not JSON');
    }
    const history = Array.isArray(body.history) ? body.history : [];
    all.push(...history);
    if (!body.nextBefore || !history.length) break;
    if (body.nextBefore === lastBefore) break;
    lastBefore = body.nextBefore;
    before = body.nextBefore;
  }
  const seen = new Set();
  return all.filter((event) => {
    const key = [event.time, event.reason, (event.anime && event.anime.slug) || '', event.episode ?? ''].join('|');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function fetchHistoryRecentEvents(fetcher = rnFetch) {
  try {
    const result = await fetcher(
      `/api/v1/user/xp/history?before=${encodeURIComponent(new Date().toISOString())}`
    );
    if (!result.ok) return null;
    const body = JSON.parse(result.text);
    return Array.isArray(body.history) ? body.history : [];
  } catch {
    return null;
  }
}

async function fetchWatchedPool(fetcher = rnFetch) {
  const folders = ['WATCHING', 'COMPLETED', 'REWATCHING', 'PAUSED', 'DROPPED'];
  const items = [];
  let counts = null;
  for (const folder of folders) {
    let offset = 0;
    for (let page = 0; page < 20; page += 1) {
      const result = await fetcher(
        `/api/v1/watchlist?limit=100&offset=${offset}&folder=${folder}`
      );
      if (result.status === 401) throw new AuthError();
      if (!result.ok) break;
      let body;
      try {
        body = JSON.parse(result.text);
      } catch {
        break;
      }
      if (!counts && body.folderCounts) counts = body.folderCounts;
      const results = Array.isArray(body.results) ? body.results : [];
      for (const entry of results) {
        const compact = compactWatchlistEntry(entry, folder);
        if (compact) items.push(compact);
      }
      offset += results.length;
      if (!results.length || offset >= (Number(body.total) || 0)) break;
    }
  }
  return { items, counts };
}

async function fetchContinuePool(fetcher = rnFetch) {
  try {
    const result = await fetcher('/api/v1/watch/continue?limit=100');
    if (!result.ok) return [];
    const body = JSON.parse(result.text);
    const entries = Array.isArray(body.data) ? body.data : Array.isArray(body.results) ? body.results : [];
    const out = [];
    for (const entry of entries) {
      const anime = (entry && entry.anime) || {};
      const slug = anime.anime_id || (entry && entry.animeId);
      if (!slug) continue;
      const format = anime.format || '';
      out.push({
        slug,
        title: pickTitle(anime.title),
        folder: 'CONTINUE',
        episodesTotal: Number(anime.episodes) || 0,
        durationMin: parseDurationMinutes(anime.duration) || (String(format).toUpperCase() === 'MOVIE' ? 90 : 24),
        format,
        status: anime.status || '',
        subbed: anime.subbed,
        dubbed: anime.dubbed
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function prepareSession() {
  const user = await fetchUserOrThrow();
  if (!state.account) {
    state.account = { username: user.username || '', name: user.displayName || user.name || user.username || '' };
  } else {
    state.account = {
      ...state.account,
      username: user.username || state.account.username || '',
      name: user.displayName || user.name || state.account.name || user.username || ''
    };
  }
  const xpInfo = await fetchXpInfoSafe();
  if (xpInfo) applyXpInfo(xpInfo, user);
  const history = await fetchHistoryAll();
  const watched = await fetchWatchedPool();
  const continueItems = await fetchContinuePool();
  if (!state.rules) state.rules = { ...DEFAULT_RULES };

  const bySlug = new Map();
  for (const item of watched.items) bySlug.set(item.slug, item);
  for (const item of continueItems) {
    if (!bySlug.has(item.slug)) bySlug.set(item.slug, item);
  }
  const pool = Array.from(bySlug.values());

  const credited = new Map();
  const blocked = new Map();
  const slugEvents = new Map();
  const completedSeries = new Set();
  for (const event of history) {
    const slug = event && event.anime && event.anime.slug;
    if (!slug) continue;
    let known = slugEvents.get(slug);
    if (!known) {
      known = new Set();
      slugEvents.set(slug, known);
    }
    known.add(eventKey(event));
    if (event.reason === 'episode_watch') addMapSet(credited, slug, event.episode);
    else if (event.reason === 'skip_rewatch') addMapSet(credited, slug, event.episode);
    else if (event.reason === 'anime_complete') completedSeries.add(slug);
    else if (event.reason === 'skip_skipped' || event.reason === 'skip_too_short' || event.reason === 'skip_no_watch') {
      if (event.episode !== null && event.episode !== undefined) addMapSet(blocked, slug, event.episode);
    }
  }
  for (const [slug, episodes] of Object.entries(state.localCredits || {})) {
    for (const episode of episodes || []) addMapSet(credited, slug, episode);
  }
  for (const [slug, episodes] of Object.entries(state.blocked || {})) {
    for (const episode of episodes || []) addMapSet(blocked, slug, episode);
  }
  for (const [slug, set] of credited) {
    const blockedSet = blocked.get(slug);
    if (!blockedSet) continue;
    for (const episode of set) blockedSet.delete(episode);
    if (!blockedSet.size) blocked.delete(slug);
  }

  session = {
    ready: true,
    pool,
    credited,
    blocked,
    seriesCache: new Map(),
    exhausted: new Set(),
    slugEvents,
    completedSeries,
    deferredCount: 0,
    counts: watched.counts || null
  };
  state.blocked = mapToObject(blocked);
  state.source = {
    pool: pool.length,
    planning: watched.counts && Number.isFinite(Number(watched.counts.PLANNING)) ? Number(watched.counts.PLANNING) : null,
    creditedEpisodes: countMapValues(credited),
    historyEvents: history.length
  };
  seleniteRuntime.pool = pool;
  seleniteRuntime.ready = true;
  seleniteRuntime.episodeCache = new Map();
  seleniteRuntime.commentQueue = [];
  seleniteRuntime.commentSeriesCursor = 0;
  seleniteRuntime.addQueue = [];
  seleniteRuntime.searchOffset = 0;
  seleniteRuntime.rateCursor = 0;
  seleniteRuntime.rateFailed = new Set();
  seleniteRuntime.backoffUntil = 0;
  seleniteRuntime.lastBalanceRefreshAt = Date.now();
  applySeleniteFromHistory(history);
  persist();
}

function estimateRemaining(series) {
  const total = Number(series.episodesTotal) || 0;
  if (!total) return null;
  const credited = session.credited.get(series.slug);
  const blocked = session.blocked.get(series.slug);
  let used = 0;
  if (credited) for (const episode of credited) if (episode >= 1 && episode <= total) used += 1;
  if (blocked) for (const episode of blocked) if (episode >= 1 && episode <= total) used += 1;
  return Math.max(0, total - used);
}

async function getSeriesEpisodes(series) {
  const cached = session.seriesCache.get(series.slug);
  if (cached) return cached;
  const episodes = await fetchSeriesEpisodes(series, rnFetch);
  session.seriesCache.set(series.slug, episodes);
  return episodes;
}

async function nextEpisodeForSeries(series) {
  let episodes;
  try {
    episodes = await getSeriesEpisodes(series);
  } catch (error) {
    if (error instanceof AuthError) throw error;
    logLine(`Could not read ${series.title}: ${shortError(error)}`);
    session.exhausted.add(series.slug);
    return null;
  }
  const credited = session.credited.get(series.slug) || new Set();
  const blocked = session.blocked.get(series.slug) || new Set();
  const minSecs = Number(state.rules.minEpisodeSecs) || 240;
  const pref = state.prefs.lang === 'sub' ? 'sub' : 'dub';
  let chosen = null;
  for (const episode of episodes) {
    if (credited.has(episode.number) || blocked.has(episode.number)) continue;
    if (episode.durationMin && episode.durationMin * 60 < minSecs + 5) continue;
    const dubFlag = episode.dubbed;
    const subFlag = episode.subbed;
    const hasDub = dubFlag === true || (typeof dubFlag === 'number' && dubFlag > 0);
    const hasSub = subFlag === true || (typeof subFlag === 'number' && subFlag > 0);
    let lang = null;
    if (dubFlag === undefined && subFlag === undefined) lang = pref;
    else if (pref === 'dub') {
      if (hasDub) lang = 'dub';
      else if (hasSub) lang = 'sub';
    } else {
      if (hasSub) lang = 'sub';
      else if (hasDub) lang = 'dub';
    }
    if (!lang) continue;
    chosen = { ...episode, lang };
    break;
  }
  if (!chosen) {
    session.exhausted.add(series.slug);
    return null;
  }
  return {
    slug: series.slug,
    title: series.title,
    ep: chosen.number,
    episodeTitle: chosen.title || '',
    lang: chosen.lang,
    seriesTag: series.folder,
    seriesTotal: series.episodesTotal,
    durationMin: chosen.durationMin || series.durationMin,
    startedAt: Date.now(),
    attempts: 0,
    baselineKeys: Array.from((session.slugEvents && session.slugEvents.get(series.slug)) || [])
  };
}

async function pickNextTarget() {
  if (!session.ready) await prepareSession();
  if (!state.running) return null;
  const rules = state.rules || DEFAULT_RULES;
  const completionsToday = Number(state.today && state.today.completions) || 0;
  const completionsPerDay = Number(rules.completionsPerDay) || 2;
  const aimForCompletions = completionsToday < completionsPerDay;
  const minSecs = Number(rules.minEpisodeSecs) || 240;
  session.deferredCount = 0;

  const candidates = [];
  const unknown = [];
  for (const series of session.pool) {
    if (session.exhausted.has(series.slug)) continue;
    if ((Number(series.durationMin) || 0) * 60 < minSecs) {
      session.exhausted.add(series.slug);
      continue;
    }
    const remaining = estimateRemaining(series);
    if (remaining === null) {
      unknown.push(series);
      continue;
    }
    if (remaining <= 0) continue;
    if (
      !aimForCompletions &&
      remaining === 1 &&
      !session.completedSeries.has(series.slug)
    ) {
      // Finishing a series after the daily completion slots are gone forfeits
      // its 50 XP completion bonus; keep the last episode for after reset.
      session.deferredCount += 1;
      continue;
    }
    candidates.push({ series, remaining });
  }
  const compareCompletions = (a, b) =>
    a.remaining * (Number(a.series.durationMin) || 24) -
      b.remaining * (Number(b.series.durationMin) || 24) ||
    a.remaining - b.remaining ||
    (Number(a.series.durationMin) || 24) - (Number(b.series.durationMin) || 24) ||
    a.series.slug.localeCompare(b.series.slug);
  const compareShortEpisodes = (a, b) =>
    (Number(a.series.durationMin) || 24) - (Number(b.series.durationMin) || 24) ||
    a.remaining - b.remaining ||
    a.series.slug.localeCompare(b.series.slug);
  candidates.sort(aimForCompletions ? compareCompletions : compareShortEpisodes);

  const order = candidates.map((item) => item.series).concat(unknown);
  for (const series of order) {
    const target = await nextEpisodeForSeries(series);
    if (target) return target;
  }
  return null;
}

async function checkAuth() {
  try {
    const result = await rnFetch('/api/v1/user');
    if (result.status === 200) {
      let body;
      try {
        body = JSON.parse(result.text);
      } catch {}
      if (body && body.user) {
        const user = body.user;
        if (!state.account) {
          state.account = {
            username: user.username || '',
            name: user.displayName || user.name || user.username || ''
          };
        } else {
          state.account = {
            ...state.account,
            username: user.username || state.account.username || '',
            name: user.displayName || user.name || state.account.name || user.username || ''
          };
        }
        return { ok: true, user };
      }
    }
    return { ok: false, status: result.status };
  } catch (error) {
    return { ok: false, error: shortError(error) };
  }
}

async function ensureWatchdogAlarm() {
  try {
    const existing = await chrome.alarms.get('ral_watchdog');
    if (!existing) {
      await chrome.alarms.create('ral_watchdog', { periodInMinutes: 0.5 });
    }
  } catch {}
}

async function clearWatchdogAlarm() {
  try {
    await chrome.alarms.clear('ral_watchdog');
  } catch {}
}

async function scheduleResetAlarm(resetAt) {
  const when = Math.max(Date.now() + 1500, Number(resetAt) + 3500);
  try {
    await chrome.alarms.create('ral_reset', { when });
  } catch {}
}

async function clearResetAlarm() {
  try {
    await chrome.alarms.clear('ral_reset');
  } catch {}
}

function addLocalCredit(slug, episode) {
  const number = Number(episode);
  if (!slug || !Number.isFinite(number)) return;
  const list = Array.isArray(state.localCredits[slug]) ? state.localCredits[slug] : [];
  if (!list.includes(number)) list.push(number);
  list.sort((a, b) => a - b);
  state.localCredits[slug] = list;
  addMapSet(session.credited, slug, number);
  const blockedSet = session.blocked.get(slug);
  if (blockedSet) {
    blockedSet.delete(number);
    if (!blockedSet.size) session.blocked.delete(slug);
    state.blocked = mapToObject(session.blocked);
  }
}

function markBlocked(slug, episode) {
  const number = Number(episode);
  if (!slug || !Number.isFinite(number)) return;
  const list = Array.isArray(state.blocked[slug]) ? state.blocked[slug] : [];
  if (!list.includes(number)) list.push(number);
  list.sort((a, b) => a - b);
  state.blocked[slug] = list;
  addMapSet(session.blocked, slug, number);
}

function scheduleUnexpectedNavCheck(epoch) {
  if (unexpectedNavTimer) clearTimeout(unexpectedNavTimer);
  unexpectedNavTimer = setTimeout(() => {
    unexpectedNavTimer = null;
    if (jobEpoch !== epoch || !state.running || !state.current) return;
    const tabId = state.runnerTabId;
    if (!tabId) return;
    chrome.tabs
      .get(tabId)
      .then((tab) => {
        if (!tab || !state.current || !state.running || jobEpoch !== epoch) return;
        const parsed = parseWatchUrl(tab.url || '');
        if (!parsed) return;
        if (parsed.slug !== state.current.slug || Number(parsed.ep) !== Number(state.current.ep)) {
          handleUnexpectedWatchNav(epoch);
        }
      })
      .catch(() => {});
  }, 1200);
}

function handleUnexpectedWatchNav(epoch) {
  if (!isEpoch(epoch)) return;
  logLine('Re:ANIME changed episodes on its own — resyncing.');
  const nextEpoch = ++jobEpoch;
  clearLoadTimer();
  clearWatchingWatch();
  if (unexpectedNavTimer) {
    clearTimeout(unexpectedNavTimer);
    unexpectedNavTimer = null;
  }
  state.current = null;
  state.episodeState = null;
  preparingActive = true;
  state.phase = 'preparing';
  state.message = 'Resyncing with your progress…';
  persist();
  (async () => {
    try {
      await prepareSession();
      if (!isEpoch(nextEpoch)) return;
      const next = await pickNextTarget();
      if (!isEpoch(nextEpoch)) return;
      if (next) await loadEpisode(next);
      else await finishQueue(nextEpoch);
    } catch (error) {
      if (error instanceof AuthError) await enterAwaitingLogin(nextEpoch);
      else failJob(error, nextEpoch);
    } finally {
      preparingActive = false;
    }
  })();
}

function clearWatchingWatch() {
  if (watchingWatchTimer) clearTimeout(watchingWatchTimer);
  watchingWatchTimer = null;
}

function startWatchingWatch(epoch) {
  clearWatchingWatch();
  if (!state.current || state.phase !== 'watching') return;
  const target = { ...state.current };
  const tick = async () => {
    watchingWatchTimer = null;
    if (!isEpoch(epoch) || state.phase !== 'watching' || !state.current) return;
    if (state.current.slug !== target.slug || Number(state.current.ep) !== Number(target.ep)) return;
    const events = await fetchHistoryRecentEvents();
    if (!isEpoch(epoch) || state.phase !== 'watching' || !state.current) return;
    if (state.current.slug !== target.slug || Number(state.current.ep) !== Number(target.ep)) return;
    if (events) {
      const handled = await processHistoryEvents(target, epoch, events);
      if (handled) return;
    }
    if (!isEpoch(epoch) || state.phase !== 'watching') return;
    watchingWatchTimer = setTimeout(tick, 5000);
  };
  watchingWatchTimer = setTimeout(tick, 5000);
}

function clearLoadingPoll() {
  if (loadingPollTimer) clearTimeout(loadingPollTimer);
  loadingPollTimer = null;
}

function clearLoadTimer() {
  if (loadTimer) clearTimeout(loadTimer);
  loadTimer = null;
  clearLoadingPoll();
}

function startLoadingPoll(epoch) {
  clearLoadingPoll();
  const tick = () => {
    loadingPollTimer = null;
    if (!isEpoch(epoch) || state.phase !== 'loading') return;
    armFlix();
    requestFlixState();
    loadingPollTimer = setTimeout(tick, 1500);
  };
  tick();
}

async function enterWaitingReset(message) {
  clearLoadTimer();
  clearWatchingWatch();
  if (unexpectedNavTimer) {
    clearTimeout(unexpectedNavTimer);
    unexpectedNavTimer = null;
  }
  if (state.selenite && state.selenite.active) await ensureWatchdogAlarm();
  else await clearWatchdogAlarm();
  await closeRunnerTab();
  state.phase = 'waiting_reset';
  state.current = null;
  state.episodeState = null;
  const resetAt = resolveResetAt();
  state.message = message || 'Daily cap reached — waiting for the 00:00 UTC reset.';
  persist();
  await scheduleResetAlarm(resetAt);
  if (state.selenite && state.selenite.active) kickSeleniteSoon(800);
}

async function finishQueue(epoch) {
  if (!isEpoch(epoch)) return;
  if (session.deferredCount > 0) {
    await enterWaitingReset(
      'Completion slots are used up — holding final episodes for after the 00:00 UTC reset.'
    );
    return;
  }
  if (shouldKeepFarmingSelenite()) {
    await enterSeleniteOnly('Watched list cleared — farming Selenite.');
    return;
  }
  await enterDone('No unwatched episodes left in your watched list.');
}

async function enterSeleniteOnly(message) {
  clearLoadTimer();
  clearWatchingWatch();
  if (unexpectedNavTimer) {
    clearTimeout(unexpectedNavTimer);
    unexpectedNavTimer = null;
  }
  await clearResetAlarm();
  await closeRunnerTab();
  state.phase = 'selenite';
  state.current = null;
  state.episodeState = null;
  state.message = message || 'Farming Selenite in a hidden tab.';
  persist();
  await ensureWatchdogAlarm();
  if (state.selenite && state.selenite.active) kickSeleniteSoon(1000);
}

async function enterDone(message) {
  clearLoadTimer();
  clearWatchingWatch();
  if (unexpectedNavTimer) {
    clearTimeout(unexpectedNavTimer);
    unexpectedNavTimer = null;
  }
  state.running = false;
  state.phase = 'done';
  state.current = null;
  state.episodeState = null;
  state.message = message;
  if (state.selenite) state.selenite.active = false;
  stopSeleniteTimer();
  persist();
  await clearWatchdogAlarm();
  await clearResetAlarm();
  await closeRunnerTab();
  await closeSeleniteTab();
}

function failJob(error, epoch) {
  if (epoch !== undefined && epoch !== jobEpoch) return;
  if (!state.running) return;
  const message = shortError(error);
  state.lastError = message;
  state.running = false;
  state.phase = 'error';
  state.current = null;
  state.episodeState = null;
  state.message = `Stopped: ${message}`;
  logLine(`Stopped: ${message}`);
  if (state.selenite) state.selenite.active = false;
  stopSeleniteTimer();
  persist();
  clearLoadTimer();
  clearWatchingWatch();
  clearWatchdogAlarm();
  clearResetAlarm();
  closeRunnerTab();
  closeSeleniteTab();
}

async function stopJob() {
  jobEpoch += 1;
  state.running = false;
  state.phase = 'idle';
  state.current = null;
  state.episodeState = null;
  state.startedAt = null;
  state.lastError = null;
  state.message = 'Stopped.';
  if (state.selenite) state.selenite.active = false;
  stopSeleniteTimer();
  persist();
  clearLoadTimer();
  clearWatchingWatch();
  if (unexpectedNavTimer) {
    clearTimeout(unexpectedNavTimer);
    unexpectedNavTimer = null;
  }
  await clearWatchdogAlarm();
  await clearResetAlarm();
  try {
    if (state.runnerTabId) {
      await chrome.tabs.sendMessage(state.runnerTabId, { type: 'RN_STOP_LOGIN' });
    }
  } catch {}
  await closeRunnerTab();
  await closeSeleniteTab();
}

async function startJob() {
  if (state.running) return;
  const now = Date.now();
  const preservedSelenite = { ...defaultSelenite(), ...(state.selenite || {}) };
  state = {
    ...defaultState(),
    prefs: { ...state.prefs },
    localCredits: state.localCredits || {},
    blocked: state.blocked || {},
    account: state.account || null,
    rules: { ...DEFAULT_RULES, ...(state.rules || {}) },
    today: state.today || null,
    source: state.source || null,
    selenite: {
      ...preservedSelenite,
      active: true,
      runEarned: 0,
      lastError: null,
      lastAction: '',
      lastCommentAt: null,
      missingRewardStreak: 0,
      addExhausted: false,
      ratingsExhausted: false,
      commentsExhausted: false
    },
    seleniteTabId: state.seleniteTabId || null,
    log: []
  };
  stopSeleniteTimer();
  state.running = true;
  state.phase = 'preparing';
  state.startedAt = now;
  state.message = 'Opening Re:ANIME…';
  state.stats = { ...emptyStats(), startedAt: now };
  session = emptySession();
  persist();
  await ensureWatchdogAlarm();
  const epoch = ++jobEpoch;
  startFlow(epoch).catch((error) => {
    if (error instanceof AuthError) enterAwaitingLogin(epoch);
    else failJob(error, epoch);
  });
}

async function startFlow(epoch) {
  const tab = await ensureRunnerTab(true);
  await waitForRunnerReady(tab.id, 30000);
  if (!isEpoch(epoch)) return;
  const auth = await checkAuth();
  if (!isEpoch(epoch)) return;
  if (!auth.ok) {
    await enterAwaitingLogin(epoch);
    return;
  }
  await beginSession(epoch);
}

async function ensureLoginWatch() {
  if (!state.running || state.phase !== 'awaiting_login') return;
  let tab = await getRunnerTab();
  if (!tab) {
    try {
      tab = await chrome.tabs.create({ url: RUNNER_URL, active: true });
      state.runnerTabId = tab.id;
      persist();
    } catch {
      return;
    }
  } else if (!String(tab.url || '').startsWith('https://reanime.cz/')) {
    try {
      await chrome.tabs.update(tab.id, { url: RUNNER_URL, active: true });
    } catch {}
  }
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'RN_WAIT_LOGIN' });
  } catch {
    // The page may still be loading; page-ready or the watchdog retries.
  }
}

async function enterAwaitingLogin(epoch) {
  clearLoadTimer();
  clearWatchingWatch();
  stopSeleniteTimer();
  await closeSeleniteTab();
  await ensureWatchdogAlarm();
  if (unexpectedNavTimer) {
    clearTimeout(unexpectedNavTimer);
    unexpectedNavTimer = null;
  }
  state.phase = 'awaiting_login';
  state.current = null;
  state.episodeState = null;
  state.message = 'Sign in to Re:ANIME in the opened tab — Auto Level starts automatically.';
  logLine('Waiting for Re:ANIME sign-in.');
  persist();
  let tab = await getRunnerTab();
  if (!tab) {
    try {
      tab = await chrome.tabs.create({ url: RUNNER_URL, active: true });
      state.runnerTabId = tab.id;
      persist();
    } catch {
      return;
    }
  } else {
    try {
      await chrome.tabs.update(tab.id, { active: true });
    } catch {}
  }
  setTimeout(() => {
    if (state.running && state.phase === 'awaiting_login') ensureLoginWatch();
  }, 500);
}

async function beginSession(epoch) {
  if (!isEpoch(epoch)) return;
  preparingActive = true;
  state.phase = 'preparing';
  state.message = 'Reading your watched list…';
  persist();
  try {
    await prepareSession();
    if (!isEpoch(epoch)) return;
    if (state.stats.startedAt === null) state.stats.startedAt = Date.now();
    if (state.stats.xpAtStart === null) state.stats.xpAtStart = Number(state.account && state.account.xpRaw) || 0;
    startSeleniteFarm();
    const maxEpisodes = Number(state.rules.episodesMaxPerDay) || 40;
    if (Number(state.today && state.today.episodes) >= maxEpisodes) {
      await enterWaitingReset();
      return;
    }
    const next = await pickNextTarget();
    if (!isEpoch(epoch)) return;
    if (!next) {
      await finishQueue(epoch);
      return;
    }
    await loadEpisode(next);
  } catch (error) {
    if (error instanceof AuthError) await enterAwaitingLogin(epoch);
    else failJob(error, epoch);
  } finally {
    preparingActive = false;
  }
}

async function loadEpisode(target, options = {}) {
  if (!state.running) return;
  const epoch = ++jobEpoch;
  clearLoadTimer();
  clearWatchingWatch();
  if (unexpectedNavTimer) {
    clearTimeout(unexpectedNavTimer);
    unexpectedNavTimer = null;
  }
  state.phase = 'loading';
  const now = Date.now();
  state.current = {
    slug: target.slug,
    title: target.title,
    ep: target.ep,
    episodeTitle: target.episodeTitle || '',
    lang: target.lang === 'sub' ? 'sub' : 'dub',
    seriesTag: target.seriesTag || '',
    seriesTotal: target.seriesTotal || 0,
    durationMin: target.durationMin || 24,
    firstStartedAt: options.firstStartedAt ?? target.firstStartedAt ?? target.startedAt ?? now,
    startedAt: now,
    loadingAt: now,
    durationSec: null,
    targetSec: null,
    resetSent: false,
    resetSentAt: 0,
    resetConfirmed: false,
    attempts: Number(options.attempts ?? target.attempts ?? 0) || 0,
    baselineKeys: Array.isArray(target.baselineKeys) ? [...target.baselineKeys] : [],
    creditReason: null
  };
  state.episodeState = { currentTime: 0, duration: 0, paused: true, ended: false, updatedAt: Date.now() };
  state.message = `Loading ${state.current.title} · Episode ${state.current.ep}`;
  lastFlix = null;
  lastRelayAt = 0;
  lastPlayAttemptAt = 0;
  persist();

  const url = buildWatchUrl(state.current);
  const minTs = Date.now();
  const pageTarget = state.current;
  const readyPromise = waitForPageReady(
    state.runnerTabId,
    (info) => watchInfoMatches(info, pageTarget),
    PAGE_READY_TIMEOUT_MS,
    minTs
  );
  try {
    await navigateRunnerTo(url);
  } catch (error) {
    readyPromise.catch(() => {});
    if (isEpoch(epoch)) await handleLoadFailure(epoch, shortError(error));
    return;
  }
  try {
    await readyPromise;
  } catch {
    if (isEpoch(epoch)) await handleLoadFailure(epoch, 'Re:ANIME watch page did not load');
    return;
  }
  if (!isEpoch(epoch) || !state.current || state.phase !== 'loading') return;
  state.current.pageReadyAt = Date.now();
  state.message = `Loading player · ${state.current.title} Ep ${state.current.ep}`;
  persist();
  armFlix();
  clearLoadTimer();
  startLoadingPoll(epoch);
  loadTimer = setTimeout(() => {
    if (isEpoch(epoch) && state.phase === 'loading') {
      handleLoadFailure(epoch, 'Player did not start in time');
    }
  }, VIDEO_LOAD_TIMEOUT_MS);
}

async function handleLoadFailure(epoch, reason) {
  if (!isEpoch(epoch)) return;
  clearLoadTimer();
  const target = state.current;
  if (!target) {
    failJob(new Error(reason), epoch);
    return;
  }
  state.stats.errors += 1;
  const attempts = Number(target.attempts) || 0;
  logLine(`Could not load ${target.title} Ep ${target.ep}: ${reason}`);
  const tab = await getRunnerTab();
  if (tab) {
    try {
      const auth = await checkAuth();
      if (!auth.ok && auth.status === 401) {
        await enterAwaitingLogin(epoch);
        return;
      }
    } catch {}
  }
  if (attempts < 1) {
    loadEpisode({ ...target, attempts: attempts + 1, firstStartedAt: target.firstStartedAt || target.startedAt });
    return;
  }
  markBlocked(target.slug, target.ep);
  state.stats.skips += 1;
  state.phase = 'preparing';
  state.message = 'Finding the next episode…';
  persist();
  await advanceToNext(epoch);
}

async function advanceToNext(epoch) {
  if (!isEpoch(epoch)) return;
  let next = null;
  try {
    next = await pickNextTarget();
  } catch (error) {
    if (error instanceof AuthError) await enterAwaitingLogin(epoch);
    else failJob(error, epoch);
    return;
  }
  if (!isEpoch(epoch)) return;
  if (next) await loadEpisode(next);
  else await finishQueue(epoch);
}

function relayProgress(flixState, force = false) {
  if (!flixState || typeof flixState.t !== 'number' || typeof flixState.d !== 'number') return;
  if (flixState.d <= 0) return;
  if (flixState.paused || flixState.ended) return;
  if (flixState.t >= flixState.d - 1.2) return;
  const now = Date.now();
  if (!force && now - lastRelayAt < 1500) return;
  lastRelayAt = now;
  sendToRunner({
    type: 'RN_WATCH_RELAY',
    currentTime: flixState.t,
    duration: flixState.d,
    paused: false
  });
}

function attemptPlay() {
  const now = Date.now();
  if (now - lastPlayAttemptAt < 4000) return;
  lastPlayAttemptAt = now;
  sendToRunner({ type: 'RN_WATCH_PLAY' });
  sendToRunner({ type: 'FLIX_PLAY' });
}

async function armFlix() {
  const tabId = state.runnerTabId;
  if (!tabId) return null;
  try {
    const response = await chrome.tabs.sendMessage(tabId, { type: 'FLIX_ARM' });
    if (response && response.state) {
      handleFlixState(response.state, tabId);
      return response.state;
    }
  } catch {}
  return null;
}

async function requestFlixState(tabId = state.runnerTabId) {
  if (!tabId) return null;
  try {
    const response = await chrome.tabs.sendMessage(tabId, { type: 'FLIX_GET_STATE' });
    if (response && response.state) {
      handleFlixState(response.state, tabId);
      return response.state;
    }
  } catch {}
  return null;
}

async function onVideoReady(flixState) {
  if (state.phase !== 'loading' || !state.current) return;
  const target = state.current;
  const epoch = jobEpoch;
  const minSecs = Number(state.rules.minEpisodeSecs) || 240;
  if (flixState.d > 0 && flixState.d < minSecs - 1) {
    clearLoadTimer();
    clearWatchingWatch();
    markBlocked(target.slug, target.ep);
    state.stats.skips += 1;
    logLine(`${target.title} Ep ${target.ep} is shorter than the XP minimum — skipped.`);
    state.phase = 'preparing';
    state.message = 'Finding the next episode…';
    persist();
    await advanceToNext(epoch);
    return;
  }
  clearLoadTimer();
  target.durationSec = flixState.d;
  target.targetSec = computeTarget(flixState.d);
  target.readyAt = Date.now();
  state.phase = 'watching';
  state.message = `Watching ${target.title} · Episode ${target.ep}`;
  persist();
  clearLoadingPoll();
  if (!target.resetSent) {
    target.resetSent = true;
    target.resetSentAt = Date.now();
    target.resetConfirmed = false;
    await sendToRunner({ type: 'FLIX_SEEK', value: 0 });
    await sendToRunner({ type: 'RN_WATCH_SEEK', value: 0 });
    await sendToRunner({ type: 'FLIX_PLAY' });
    await sendToRunner({ type: 'RN_WATCH_PLAY' });
    sendToRunner({
      type: 'RN_WATCH_RELAY',
      currentTime: 0,
      duration: flixState.d,
      paused: false
    });
    persist();
  }
  startWatchingWatch(epoch);
}

function handleFlixState(flixState, tabId) {
  if (!flixState || tabId !== state.runnerTabId || !state.running) return;
  if (!state.current) return;
  lastFlix = { ...flixState, at: Date.now() };
  state.episodeState = {
    currentTime: Number(flixState.t) || 0,
    duration: Number(flixState.d) || 0,
    paused: !!flixState.paused,
    ended: !!flixState.ended,
    updatedAt: Date.now()
  };
  if (state.phase === 'loading') {
    if (state.current.pageReadyAt && flixState.d > 0) onVideoReady(flixState);
    return;
  }
  if (state.phase !== 'watching' && state.phase !== 'crediting') return;

  if (state.phase === 'watching' && !state.current.resetConfirmed) {
    if (flixState.t <= 10) {
      state.current.resetConfirmed = true;
    } else {
      if (flixState.paused && !flixState.ended) attemptPlay();
      if (Date.now() - (Number(state.current.resetSentAt) || 0) > 8000) {
        state.current.resetSentAt = Date.now();
        sendToRunner({ type: 'FLIX_SEEK', value: 0 });
        sendToRunner({ type: 'RN_WATCH_SEEK', value: 0 });
        sendToRunner({ type: 'FLIX_PLAY' });
        sendToRunner({ type: 'RN_WATCH_PLAY' });
      }
      return;
    }
  }

  if (flixState.d > 0) {
    if (!state.current.durationSec || Math.abs(state.current.durationSec - flixState.d) > 1) {
      state.current.durationSec = flixState.d;
    }
    if (!state.current.targetSec) state.current.targetSec = computeTarget(flixState.d);
  }
  if (state.phase === 'watching') {
    const minSecs = Number(state.rules.minEpisodeSecs) || 240;
    if (flixState.d > 0 && flixState.d < minSecs - 1) {
      const target = { ...state.current };
      const epoch = jobEpoch;
      clearWatchingWatch();
      markBlocked(target.slug, target.ep);
      state.stats.skips += 1;
      logLine(`${target.title} Ep ${target.ep} is shorter than the XP minimum — skipped.`);
      state.phase = 'preparing';
      state.message = 'Finding the next episode…';
      persist();
      advanceToNext(epoch);
      return;
    }
    const targetSec = state.current.targetSec || computeTarget(flixState.d);
    if (flixState.d > 0 && (flixState.t >= targetSec || flixState.ended || flixState.t >= flixState.d - 1.05)) {
      enterCrediting(flixState.ended ? 'ended' : 'threshold');
    } else if (flixState.paused && !flixState.ended) {
      attemptPlay();
    }
    relayProgress(flixState, false);
  } else if (state.phase === 'crediting') {
    if (flixState.paused && !flixState.ended) attemptPlay();
    relayProgress(flixState, true);
  }
  persistThrottled(3500);
}

function enterCrediting(reason) {
  if (state.phase !== 'watching' || !state.current) return;
  clearLoadingPoll();
  clearWatchingWatch();
  state.phase = 'crediting';
  state.current.creditReason = reason || 'threshold';
  state.current.creditStartedAt = Date.now();
  state.message = `Confirming XP · ${state.current.title} Ep ${state.current.ep}`;
  persist();
  if (lastFlix) relayProgress(lastFlix, true);
  sendToRunner({ type: 'RN_WATCH_NUDGE' });
  ensureCreditLoop();
}

function ensureCreditLoop() {
  if (creditLoopActive) return;
  if (!state.running || state.phase !== 'crediting' || !state.current) return;
  runCreditLoop(jobEpoch);
}

function rememberEvents(events) {
  if (!Array.isArray(events)) return;
  if (!session.slugEvents) session.slugEvents = new Map();
  for (const event of events) {
    const slug = event && event.anime && event.anime.slug;
    if (!slug) continue;
    let known = session.slugEvents.get(slug);
    if (!known) {
      known = new Set();
      session.slugEvents.set(slug, known);
    }
    known.add(eventKey(event));
  }
}

async function processHistoryEvents(target, epoch, events) {
  rememberEvents(events);
  const credit = events.find(
    (event) =>
      event.reason === 'episode_watch' &&
      event.anime &&
      event.anime.slug === target.slug &&
      Number(event.episode) === Number(target.ep) &&
      isNewTargetEvent(target, event)
  );
  if (credit) {
    await handleCredit(target, epoch, credit, events);
    return true;
  }
  const skip = events.find(
    (event) =>
      typeof event.reason === 'string' &&
      event.reason.startsWith('skip_') &&
      event.reason !== 'skip_completion_limit' &&
      event.anime &&
      event.anime.slug === target.slug &&
      (event.episode === null ||
        event.episode === undefined ||
        Number(event.episode) === Number(target.ep)) &&
      isNewTargetEvent(target, event)
  );
  if (skip) {
    await handleSkip(target, epoch, skip);
    return true;
  }
  return false;
}

async function runCreditLoop(epoch) {
  if (creditLoopActive) return;
  creditLoopActive = true;
  const target = state.current ? { ...state.current } : null;
  const started = Date.now();
  try {
    while (
      state.running &&
      state.phase === 'crediting' &&
      jobEpoch === epoch &&
      state.current &&
      target &&
      state.current.slug === target.slug &&
      Number(state.current.ep) === Number(target.ep)
    ) {
      if (lastFlix) {
        relayProgress(lastFlix, true);
        if (lastFlix.paused && !lastFlix.ended) attemptPlay();
      }
      sendToRunner({ type: 'RN_WATCH_NUDGE' });
      const events = await fetchHistoryRecentEvents();
      if (events) {
        const handled = await processHistoryEvents(target, epoch, events);
        if (handled) return;
      }
      if (Date.now() - started > CREDIT_TIMEOUT_MS) {
        await handleCreditTimeout(target, epoch);
        return;
      }
      await sleep(CREDIT_POLL_MS);
    }
  } catch (error) {
    if (state.running && jobEpoch === epoch) {
      logLine(`XP check error: ${shortError(error)}`);
    }
  } finally {
    creditLoopActive = false;
  }
}

async function handleCredit(target, epoch, creditEvent, events) {
  if (!isEpoch(epoch)) return;
  clearWatchingWatch();
  state.phase = 'crediting';
  state.message = `Confirming XP · ${target.title} Ep ${target.ep}`;
  const multiplier = Number(state.rules.displayMultiplier) || 100;
  const episodeAward = Math.abs(Number(creditEvent.delta) || 0) * multiplier;
  addLocalCredit(target.slug, target.ep);
  state.stats.episodesCredited += 1;
  state.stats.lastCreditAt = Date.now();
  state.stats.lastAward = episodeAward;
  const beforeCompletions = Number(state.today && state.today.completions) || 0;
  const beforeEpisodes = Number(state.today && state.today.episodes) || 0;
  const beforeDay = state.today && state.today.day;
  let completionEvent = (events || []).find(
    (event) =>
      event.reason === 'anime_complete' &&
      event.anime &&
      event.anime.slug === target.slug &&
      isNewTargetEvent(target, event)
  );
  let completionAward = 0;
  if (completionEvent) {
    const delta = Number(completionEvent.delta);
    if (Number.isFinite(delta) && delta > 0) completionAward = delta * multiplier;
  }

  const info = await fetchXpInfoSafe();
  if (info) {
    applyXpInfo(info, null);
    if (state.today && state.today.day === beforeDay) {
      const afterEpisodes = Number(state.today.episodes) || 0;
      if (afterEpisodes <= beforeEpisodes) state.today.episodes = beforeEpisodes + 1;
    }
  } else if (state.today) {
    state.today.episodes = (Number(state.today.episodes) || 0) + 1;
  }
  const afterCompletions = Number(state.today && state.today.completions) || 0;
  if (!completionAward && afterCompletions > beforeCompletions) {
    completionAward = Math.abs(Number(state.rules.completion) || 50) * multiplier;
    completionEvent = { synthetic: true };
  }
  if (completionAward) {
    state.stats.completions += 1;
    logLine(
      `+${fmtNumber(episodeAward)} XP — ${target.title} Ep ${target.ep} · series finished +${fmtNumber(completionAward)} XP`
    );
  } else if (completionEvent) {
    logLine(
      `+${fmtNumber(episodeAward)} XP — ${target.title} Ep ${target.ep} · series finished, completion bonus queued`
    );
  } else {
    logLine(`+${fmtNumber(episodeAward)} XP — ${target.title} Ep ${target.ep}`);
  }
  persist();
  if (!isEpoch(epoch) || !state.running) return;

  const maxEpisodes = Number(state.rules.episodesMaxPerDay) || 40;
  if ((Number(state.today && state.today.episodes) || 0) >= maxEpisodes) {
    await enterWaitingReset();
    return;
  }
  await advanceToNext(epoch);
}

async function handleSkip(target, epoch, skipEvent) {
  if (!isEpoch(epoch)) return;
  clearWatchingWatch();
  state.phase = 'preparing';
  state.message = 'Finding the next episode…';
  const reason = skipEvent.reason;
  if (reason === 'skip_rewatch') {
    addLocalCredit(target.slug, target.ep);
    logLine(`${target.title} Ep ${target.ep} was already watched — moving on.`);
    persist();
    state.phase = 'preparing';
    state.message = 'Finding the next episode…';
    await advanceToNext(epoch);
    return;
  }
  if (reason === 'skip_daily_limit') {
    logLine('Daily episode cap reached on Re:ANIME.');
    const info = await fetchXpInfoSafe();
    if (info) applyXpInfo(info, null);
    await enterWaitingReset();
    return;
  }
  const labels = {
    skip_skipped: 'too much skipped',
    skip_too_short: 'shorter than the XP minimum',
    skip_no_watch: 'no watch recorded'
  };
  markBlocked(target.slug, target.ep);
  state.stats.skips += 1;
  logLine(`${target.title} Ep ${target.ep} did not count (${labels[reason] || reason}) — skipped.`);
  state.phase = 'preparing';
  state.message = 'Finding the next episode…';
  persist();
  await advanceToNext(epoch);
}

async function handleCreditTimeout(target, epoch) {
  if (!isEpoch(epoch)) return;
  const info = await fetchXpInfoSafe();
  if (info) applyXpInfo(info, null);
  const maxEpisodes = Number(state.rules.episodesMaxPerDay) || 40;
  if ((Number(state.today && state.today.episodes) || 0) >= maxEpisodes) {
    await enterWaitingReset();
    return;
  }
  const attempts = Number(target.attempts) || 0;
  logLine(
    `XP confirmation timed out for ${target.title} Ep ${target.ep}${attempts < 1 ? ' — retrying once.' : ' — skipping.'}`
  );
  if (attempts < 1) {
    await loadEpisode({
      ...target,
      attempts: attempts + 1,
      firstStartedAt: target.firstStartedAt || target.startedAt
    });
    return;
  }
  markBlocked(target.slug, target.ep);
  state.stats.skips += 1;
  state.phase = 'preparing';
  state.message = 'Finding the next episode…';
  persist();
  await advanceToNext(epoch);
}

async function handleResetAlarm() {
  if (!state.running || state.phase !== 'waiting_reset') return;
  const resetAt = resolveResetAt();
  if (Date.now() + 1000 < resetAt) {
    await scheduleResetAlarm(resetAt);
    return;
  }
  const epoch = ++jobEpoch;
  preparingActive = true;
  await ensureWatchdogAlarm();
  state.phase = 'preparing';
  state.message = 'New day — opening Re:ANIME…';
  persist();
  try {
    const tab = await ensureRunnerTab(true);
    await waitForRunnerReady(tab.id, 30000);
    if (!isEpoch(epoch)) return;
    const auth = await checkAuth();
    if (!isEpoch(epoch)) return;
    if (!auth.ok) {
      await enterAwaitingLogin(epoch);
      return;
    }
    await prepareSession();
    if (!isEpoch(epoch)) return;
    if (state.selenite && state.selenite.active) kickSeleniteSoon(500);
    const maxEpisodes = Number(state.rules.episodesMaxPerDay) || 40;
    if ((Number(state.today && state.today.episodes) || 0) >= maxEpisodes) {
      state.phase = 'waiting_reset';
      state.message = 'Daily cap still active — checking again shortly.';
      persist();
      if (state.selenite && state.selenite.active) await ensureWatchdogAlarm();
      else await clearWatchdogAlarm();
      await closeRunnerTab();
      await scheduleResetAlarm(Date.now() + 60000);
      if (state.selenite && state.selenite.active) kickSeleniteSoon(500);
      return;
    }
    const next = await pickNextTarget();
    if (!isEpoch(epoch)) return;
    if (next) await loadEpisode(next);
    else await finishQueue(epoch);
  } catch (error) {
    if (error instanceof AuthError) await enterAwaitingLogin(epoch);
    else failJob(error, epoch);
  } finally {
    preparingActive = false;
  }
}

async function watchdogTick() {
  if (!state.running) return;
  if (
    state.selenite &&
    state.selenite.active &&
    !seleniteKickTimer &&
    !seleniteRuntime.busy &&
    !['awaiting_login', 'preparing', 'idle', 'error', 'done'].includes(state.phase)
  ) {
    seleniteTick().catch(() => {});
  }
  try {
    if (state.phase === 'waiting_reset') {
      const resetAt = resolveResetAt();
      if (Date.now() >= resetAt) await handleResetAlarm();
      else await scheduleResetAlarm(resetAt);
      return;
    }
    if (state.phase === 'awaiting_login') {
      await ensureLoginWatch();
      return;
    }
    if (state.phase === 'selenite') {
      return;
    }
    if (state.phase === 'preparing') {
      const stalled = Date.now() - (Number(state.updatedAt) || 0) > 45000;
      if (stalled && !preparingActive && !recoveryInFlight) recoverIfNeeded();
      return;
    }
    const tab = await getRunnerTab();
    if (!tab) {
      if (!recoveryInFlight) recoverIfNeeded();
      return;
    }
    if (state.phase === 'loading') {
      const age = Date.now() - (Number(state.current && state.current.loadingAt) || 0);
      if (age > VIDEO_LOAD_TIMEOUT_MS + 8000) {
        await handleLoadFailure(jobEpoch, 'Player did not start in time');
      } else {
        if (!loadingPollTimer) startLoadingPoll(jobEpoch);
      }
      return;
    }
    if (state.phase === 'watching') {
      const lastUpdate = Number(state.episodeState && state.episodeState.updatedAt) || 0;
      if (Date.now() - lastUpdate > 20000) {
        armFlix();
        requestFlixState();
      }
      if (
        state.current &&
        state.episodeState &&
        state.current.targetSec &&
        state.episodeState.currentTime >= state.current.targetSec
      ) {
        enterCrediting('threshold');
      }
      return;
    }
    if (state.phase === 'crediting') {
      ensureCreditLoop();
    }
  } catch {}
}

async function recoverIfNeeded() {
  if (!state.running || recoveryInFlight) return;
  recoveryInFlight = true;
  try {
    if (state.phase === 'waiting_reset') {
      await scheduleResetAlarm(resolveResetAt());
      if (state.selenite && state.selenite.active) kickSeleniteSoon(800);
      return;
    }
    if (state.phase === 'awaiting_login') {
      await ensureLoginWatch();
      return;
    }
    if (state.phase === 'selenite') {
      await ensureWatchdogAlarm();
      if (state.selenite && state.selenite.active) kickSeleniteSoon(800);
      return;
    }
    if (state.phase === 'preparing') {
      const epoch = ++jobEpoch;
      const tab = await ensureRunnerTab(false);
      await waitForRunnerReady(tab.id, 25000);
      if (!isEpoch(epoch)) return;
      const auth = await checkAuth();
      if (!isEpoch(epoch)) return;
      if (!auth.ok) {
        await enterAwaitingLogin(epoch);
        return;
      }
      await beginSession(epoch);
      return;
    }
    if (state.phase === 'loading' || state.phase === 'watching' || state.phase === 'crediting') {
      const tab = await getRunnerTab();
      if (!tab) {
        const epoch = ++jobEpoch;
        state.phase = 'preparing';
        state.message = 'Reopening Re:ANIME…';
        persist();
        const newTab = await ensureRunnerTab(true);
        await waitForRunnerReady(newTab.id, 25000);
        if (!isEpoch(epoch)) return;
        const auth = await checkAuth();
        if (!isEpoch(epoch)) return;
        if (!auth.ok) {
          await enterAwaitingLogin(epoch);
          return;
        }
        await prepareSession();
        if (!isEpoch(epoch)) return;
        const next = await pickNextTarget();
        if (!isEpoch(epoch)) return;
        if (next) await loadEpisode(next);
        else await finishQueue(epoch);
        return;
      }
      if (state.phase === 'loading' && state.current && !state.current.pageReadyAt) {
        const current = state.current;
        await loadEpisode(current, {
          attempts: current.attempts,
          firstStartedAt: current.firstStartedAt
        });
        return;
      }
      const parsed = parseWatchUrl(tab.url || '');
      if (
        state.current &&
        parsed &&
        (parsed.slug !== state.current.slug || Number(parsed.ep) !== Number(state.current.ep))
      ) {
        scheduleUnexpectedNavCheck(jobEpoch);
        return;
      }
      armFlix();
      requestFlixState();
      if (state.phase === 'watching') startWatchingWatch(jobEpoch);
      if (state.phase === 'crediting') ensureCreditLoop();
    }
  } catch (error) {
    if (error instanceof AuthError) await enterAwaitingLogin(jobEpoch);
    else failJob(error, jobEpoch);
  } finally {
    recoveryInFlight = false;
  }
}

async function handlePageReadyMessage(message, sender) {
  const tabId = sender && sender.tab && sender.tab.id;
  if (!tabId) return { ok: true };
  const info = { href: message.href || '', path: message.path || '', ts: Date.now() };
  pageReadyCache.set(tabId, info);
  resolvePageWaiters(tabId, info);
  if (tabId === state.runnerTabId && state.running) {
    if (state.phase === 'awaiting_login') {
      setTimeout(() => {
        if (state.running && state.phase === 'awaiting_login') ensureLoginWatch();
      }, 300);
    } else if (
      state.current &&
      ['loading', 'watching', 'crediting'].includes(state.phase) &&
      String(info.path).startsWith('/watch/')
    ) {
      const parsed = parseWatchUrl(info.href);
      if (parsed && (parsed.slug !== state.current.slug || Number(parsed.ep) !== Number(state.current.ep))) {
        scheduleUnexpectedNavCheck(jobEpoch);
      }
    }
  }
  return { ok: true };
}

function handleAuthOkMessage(message, sender) {
  if (!sender || !sender.tab || sender.tab.id !== state.runnerTabId) return { ok: false };
  if (!state.running || state.phase !== 'awaiting_login') return { ok: true };
  if (!state.account) {
    state.account = {
      username: (message.user && message.user.username) || '',
      name: (message.user && message.user.name) || ''
    };
  } else {
    state.account = {
      ...state.account,
      username: (message.user && message.user.username) || state.account.username || '',
      name: (message.user && message.user.name) || state.account.name || ''
    };
  }
  const epoch = ++jobEpoch;
  state.phase = 'preparing';
  state.message = 'Signed in — reading your watched list…';
  persist();
  beginSession(epoch);
  return { ok: true };
}

async function doInit() {
  await loadFromStorage();
  if (!state.running) return;
  await ensureWatchdogAlarm();
  if (state.phase === 'waiting_reset') {
    await scheduleResetAlarm(resolveResetAt());
    if (state.selenite && state.selenite.active) kickSeleniteSoon(800);
    return;
  }
  if (state.phase === 'idle' || state.phase === 'done' || state.phase === 'error') return;
  recoverIfNeeded();
}

function init() {
  if (!initPromise) initPromise = doInit();
  return initPromise;
}

const readyPromise = init();

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    await readyPromise;
    if (!message || typeof message.type !== 'string') return { ok: false };
    if (message.type === 'RN_GET_STATE') return { ok: true, state };
    if (message.type === 'RN_START') {
      await startJob();
      return { ok: true, state };
    }
    if (message.type === 'RN_STOP') {
      await stopJob();
      return { ok: true, state };
    }
    if (message.type === 'RN_SET_LANG') {
      state.prefs = { lang: message.lang === 'sub' ? 'sub' : 'dub' };
      await persist();
      return { ok: true, state };
    }
    if (message.type === 'RN_PAGE_READY') return handlePageReadyMessage(message, sender);
    if (message.type === 'RN_AUTH_OK') return handleAuthOkMessage(message, sender);
    if (message.type === 'FLIX_STATE') {
      if (sender && sender.tab && sender.tab.id === state.runnerTabId) {
        handleFlixState(message.state, sender.tab.id);
      }
      return { ok: true };
    }
    return { ok: false };
  })()
    .then((result) => {
      try {
        sendResponse(result);
      } catch {}
    })
    .catch((error) => {
      try {
        sendResponse({ ok: false, error: shortError(error) });
      } catch {}
    });
  return true;
});

chrome.alarms.onAlarm.addListener((alarm) => {
  readyPromise.then(async () => {
    if (alarm.name === 'ral_reset') await handleResetAlarm();
    else if (alarm.name === 'ral_watchdog') await watchdogTick();
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  readyPromise.then(() => {
    if (tabId === state.seleniteTabId) {
      if (expectedClose.has(tabId)) {
        expectedClose.delete(tabId);
        state.seleniteTabId = null;
        return;
      }
      state.seleniteTabId = null;
      if (state.running && state.selenite && state.selenite.active) {
        kickSeleniteSoon(1200);
      }
      return;
    }
    if (tabId !== state.runnerTabId) return;
    if (expectedClose.has(tabId)) {
      expectedClose.delete(tabId);
      return;
    }
    state.runnerTabId = null;
    if (!state.running) return;
    if (state.phase === 'waiting_reset') return;
    jobEpoch += 1;
    state.running = false;
    state.phase = 'idle';
    state.current = null;
    state.episodeState = null;
    state.startedAt = null;
    state.message = 'Automation tab was closed — press Start to resume.';
    clearWatchdogAlarm();
    clearResetAlarm();
    persist();
  });
});
