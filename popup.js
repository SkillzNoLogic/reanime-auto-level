// Re:ANIME Auto Level — popup.
const $ = (id) => document.getElementById(id);

const DEFAULT_RULES = {
  episodeFull: 10,
  episodeDiminished: 2,
  episodesFullPerDay: 8,
  episodesMaxPerDay: 40,
  completion: 50,
  completionsPerDay: 2,
  streakBase: 20,
  streakStep: 5,
  streakMax: 50,
  watchedFraction: 0.5,
  minEpisodeSecs: 240,
  displayMultiplier: 100,
  minCommentChars: 20,
  watchlistSelenitePerDay: 10,
  ratingSelenitePerDay: 10
};

let currentState = null;
let busy = false;
let polling = false;

function fmt(value) {
  return (Number(value) || 0).toLocaleString('en-US');
}

function fmtClock(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  return `${minutes}:${String(secs).padStart(2, '0')}`;
}

function fmtDuration(ms) {
  const totalMinutes = Math.max(0, Math.ceil((Number(ms) || 0) / 60000));
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function nextUtcMidnight() {
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0);
}

function sendMessage(message) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message).then(resolve).catch(() => resolve(null));
    } catch {
      resolve(null);
    }
  });
}

function renderAccount(state, rules) {
  const account = state.account || null;
  const multiplier = Number(account && account.multiplier) || Number(rules.displayMultiplier) || 100;
  const hasName = !!(account && (account.name || account.username));
  const nameEl = $('account-name');
  if (hasName) {
    nameEl.textContent = account.name || account.username;
    nameEl.title = account.username || '';
  } else if (state.phase === 'awaiting_login') {
    nameEl.textContent = 'Sign in to Re:ANIME';
    nameEl.title = '';
  } else {
    nameEl.textContent = 'Not connected';
    nameEl.title = '';
  }
  const hasLevel = account && account.level !== null && account.level !== undefined;
  $('level').textContent = hasLevel ? String(account.level) : '\u2014';
  const fill = $('level-fill');
  if (hasLevel) {
    const into = (Number(account.xpIntoLevelRaw) || 0) * multiplier;
    const cost = (Number(account.xpLevelCostRaw) || 1) * multiplier;
    const pct = cost > 0 ? Math.max(0, Math.min(100, (into / cost) * 100)) : 0;
    fill.style.width = `${pct}%`;
    $('level-xp').textContent = `${fmt(into)} / ${fmt(cost)} XP this level`;
    const rawXp = Number(account.xpRaw);
    $('total-xp').textContent = Number.isFinite(rawXp)
      ? `${fmt(rawXp * multiplier)} XP total`
      : '\u2014';
  } else {
    fill.style.width = '0%';
    $('level-xp').textContent = '\u2014';
    $('total-xp').textContent = '\u2014';
  }
}

function renderToday(state, rules) {
  const account = state.account || null;
  const today = state.today || null;
  const multiplier = Number(rules.displayMultiplier) || 100;
  const maxEpisodes = Number(rules.episodesMaxPerDay) || 40;
  const fullPerDay = Number(rules.episodesFullPerDay) || 8;
  const completionsPerDay = Number(rules.completionsPerDay) || 2;
  const episodes = Number(today && today.episodes) || 0;
  const completions = Number(today && today.completions) || 0;

  $('ep-count').textContent = `${episodes} / ${maxEpisodes}`;
  $('ep-fill').style.width = `${Math.max(0, Math.min(100, maxEpisodes ? (episodes / maxEpisodes) * 100 : 0))}%`;

  const full = Math.min(episodes, fullPerDay);
  const diminished = Math.max(0, Math.min(episodes, maxEpisodes) - full);
  const streakBonusRaw = Number(today && today.streakBonus) || 0;
  const rawHaul =
    full * (Number(rules.episodeFull) || 10) +
    diminished * (Number(rules.episodeDiminished) || 2) +
    completions * (Number(rules.completion) || 50) +
    streakBonusRaw;
  $('haul').textContent = today ? `\u2248 ${fmt(rawHaul * multiplier)} XP today` : '\u2014';

  $('full-chip').textContent = `${full} / ${fullPerDay} full-value`;
  $('comp-chip').textContent = `${completions} / ${completionsPerDay} series`;
  const streakDays = Number(
    (today && today.streakDays) || (account && account.streakDays) || 0
  );
  if (today && today.streakTicked) {
    $('streak-chip').textContent = `${streakDays}d streak \u00b7 +${fmt(streakBonusRaw * multiplier)} XP`;
  } else if (today) {
    $('streak-chip').textContent = `${streakDays}d streak \u00b7 bonus pending`;
  } else {
    $('streak-chip').textContent = '0 day streak';
  }

  const resetAtRaw = today && today.resetAt ? Date.parse(today.resetAt) : NaN;
  const resetAt = Number.isFinite(resetAtRaw) ? resetAtRaw : nextUtcMidnight();
  $('reset-label').textContent = `Resets in ${fmtDuration(Math.max(0, resetAt - Date.now()))}`;
  $('reset-label').title = new Date(resetAt).toISOString().replace('.000Z', ' UTC');

  const source = state.source;
  if (source && Number.isFinite(Number(source.pool))) {
    const parts = [`Watched list \u00b7 ${fmt(source.pool)} series`];
    if (source.planning !== null && source.planning !== undefined) {
      parts.push(`${fmt(source.planning)} Planning skipped`);
    }
    const line = parts.join(' \u00b7 ');
    $('source-line').textContent = line;
    $('source-line').title = line;
  } else {
    $('source-line').textContent = 'Watched list only';
    $('source-line').title = 'Uses Watching, Completed, Rewatching, Paused, Dropped and Continue Watching. Planning is excluded.';
  }

  const stats = state.stats || {};
  const credited = Number(stats.episodesCredited) || 0;
  const finishes = Number(stats.completions) || 0;
  if (credited > 0 || finishes > 0 || (state.running && state.phase === 'preparing')) {
    const parts = [];
    if (account && Number.isFinite(Number(stats.xpAtStart)) && Number.isFinite(Number(account.xpRaw))) {
      const gained = Math.max(0, (Number(account.xpRaw) - Number(stats.xpAtStart)) * multiplier);
      parts.push(`+${fmt(gained)} XP`);
    }
    if (credited > 0) parts.push(`${credited} ep${credited === 1 ? '' : 's'}`);
    if (finishes > 0) parts.push(`${finishes} finished`);
    $('run-line').textContent = parts.length ? `Run: ${parts.join(' \u00b7 ')}` : '';
    $('run-line').title = 'This run';
  } else {
    $('run-line').textContent = '';
    $('run-line').title = '';
  }
}

function renderSelenite(state, rules) {
  const sel = state.selenite || {};
  const adds = Number(sel.addsToday) || 0;
  const ratings = Number(sel.ratingsToday) || 0;
  const comments = Number(sel.commentsToday) || 0;
  const addsCap = Number(sel.addsCap) || Number(rules.watchlistSelenitePerDay) || 10;
  const ratingsCap = Number(sel.ratingsCap) || Number(rules.ratingSelenitePerDay) || 10;
  const hasBalance = sel.available !== null && sel.available !== undefined && Number.isFinite(Number(sel.available));
  $('sel-balance').textContent = hasBalance ? fmt(sel.available) : '\u2014';
  const balanceEl = $('sel-balance');
  const aura = Number(sel.aura);
  const spent = Number(sel.spent);
  balanceEl.title = [
    Number.isFinite(aura) ? `Aura ${fmt(aura)}` : '',
    Number.isFinite(spent) ? `Spent ${fmt(spent)}` : ''
  ].filter(Boolean).join(' \u00b7 ');
  $('sel-adds').textContent = `Adds ${adds} / ${addsCap}`;
  $('sel-adds').title = 'First-time watchlist adds go to Planning';
  $('sel-ratings').textContent = `Ratings ${ratings} / ${ratingsCap}`;
  $('sel-comments').textContent = sel.flagged ? 'Comments paused' : `Comments ${comments}`;
  $('sel-comments').title = sel.flagged
    ? 'Comments are paused because the site is not paying Selenite for them.'
    : 'Permanent comments on episodes from your watched list, 20+ characters each';
  $('sel-today').textContent = `+${fmt(adds + ratings + comments)} farmed today`;
  const last = sel.lastError || sel.lastAction || (sel.active ? 'Farming adds, ratings, comments' : 'Auto-farm idle');
  $('sel-last').textContent = last;
  $('sel-last').title = last;
}

function renderStatus(state, rules) {
  const phase = state.phase || 'idle';
  const current = state.current || null;
  const episode = state.episodeState || null;
  const account = state.account || null;
  const nowEl = $('now-playing');
  const dot = $('status-dot');
  const langTag = $('current-lang');
  let title = 'Idle';
  let text = account && account.level !== null && account.level !== undefined
    ? 'Press Start to continue from your watched list.'
    : 'Press Start. If you\u2019re signed out, Re:ANIME opens for sign-in.';
  let dotClass = 'idle';

  if (phase === 'awaiting_login') {
    title = 'Sign in to Re:ANIME';
    text = 'Sign in on the tab that opened. Auto Level starts on its own once you\u2019re in.';
    dotClass = 'waiting';
  } else if (phase === 'preparing') {
    title = 'Reading your watched list';
    text = 'Checking history, today\u2019s limits, and unwatched episodes\u2026';
    dotClass = 'busy';
  } else if (phase === 'loading') {
    title = 'Loading episode';
    text = current ? 'Opening the player on Re:ANIME\u2026' : 'Opening Re:ANIME\u2026';
    dotClass = 'busy';
  } else if (phase === 'watching') {
    title = 'Watching';
    text = 'Playing through the XP window on Re:ANIME.';
    dotClass = 'live';
  } else if (phase === 'crediting') {
    title = 'Confirming XP';
    text = 'Waiting for Re:ANIME to record this episode\u2019s XP\u2026';
    dotClass = 'busy';
  } else if (phase === 'waiting_reset') {
    const maxEpisodes = Number(rules.episodesMaxPerDay) || 40;
    const episodesToday = Number(state.today && state.today.episodes) || 0;
    title = episodesToday >= maxEpisodes ? 'Daily cap reached' : 'Waiting for reset';
    text =
      state.message ||
      (episodesToday >= maxEpisodes
        ? `All ${maxEpisodes} paid episodes are in for today. Resuming after 00:00 UTC.`
        : 'Resuming after 00:00 UTC.');
    dotClass = 'waiting';
  } else if (phase === 'selenite') {
    title = 'Farming Selenite';
    text = state.message || 'Watched list cleared — Selenite farm running in a hidden tab.';
    dotClass = 'live';
  } else if (phase === 'done') {
    title = 'Watched list cleared';
    text = state.message || 'No unwatched episodes left in your watched list.';
    dotClass = 'done';
  } else if (phase === 'error') {
    title = 'Paused on an error';
    text = state.message || state.lastError || 'Something stopped the run.';
    dotClass = 'error';
  }

  $('status-title').textContent = title;
  $('status-text').textContent = text;
  dot.className = `dot ${dotClass}`;

  if (current) {
    nowEl.hidden = false;
    $('now-title').textContent = current.title || 'Unknown series';
    const episodeTitle = current.episodeTitle ? ` \u00b7 ${current.episodeTitle}` : '';
    const langLabel = current.lang === 'sub' ? 'Sub' : 'Dub';
    $('now-ep').textContent = `Episode ${current.ep}${episodeTitle} \u00b7 ${langLabel}`;
    langTag.hidden = false;
    langTag.textContent = langLabel;

    const duration =
      Number(current.durationSec) ||
      Number(episode && episode.duration) ||
      (Number(current.durationMin) || 0) * 60;
    const target =
      Number(current.targetSec) ||
      (duration > 0
        ? duration *
          Math.min(
            0.95,
            Math.max(0.8, Number(rules.watchedFraction) || 0.5) + 0.02
          )
        : 0);
    const time = Number(episode && episode.currentTime) || 0;
    const pct = target > 0 ? Math.max(0, Math.min(100, (time / target) * 100)) : 0;
    $('ep-progress').style.width = `${pct}%`;
    $('time-current').textContent = fmtClock(time);
    if (target > 0) $('time-target').textContent = `${fmtClock(target)} to XP`;
    else if (phase === 'loading') $('time-target').textContent = 'Loading\u2026';
    else $('time-target').textContent = '\u2014';
  } else {
    nowEl.hidden = true;
    langTag.hidden = true;
    $('ep-progress').style.width = '0%';
  }

  const running = !!state.running;
  const button = $('primary');
  button.textContent = running ? 'Stop' : 'Start';
  button.classList.toggle('is-stop', running);
  button.disabled = busy;
  button.title = running ? 'Stop Auto Level and Selenite farm' : 'Start Auto Level and Selenite farm';
}

function render() {
  const state = currentState || { phase: 'idle', rules: DEFAULT_RULES, prefs: { lang: 'dub' } };
  const rules = { ...DEFAULT_RULES, ...(state.rules || {}) };
  const lang = state.prefs && state.prefs.lang === 'sub' ? 'sub' : 'dub';
  for (const button of document.querySelectorAll('.seg button')) {
    const active = button.dataset.lang === lang;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
  renderAccount(state, rules);
  renderToday(state, rules);
  renderSelenite(state, rules);
  renderStatus(state, rules);
}

async function poll() {
  if (polling) return;
  polling = true;
  try {
    const response = await sendMessage({ type: 'RN_GET_STATE' });
    if (response && response.ok && response.state) {
      currentState = response.state;
    }
  } finally {
    polling = false;
  }
}

async function onPrimaryClick() {
  if (busy) return;
  busy = true;
  render();
  const wasRunning = !!(currentState && currentState.running);
  const response = await sendMessage({ type: wasRunning ? 'RN_STOP' : 'RN_START' });
  if (response && response.ok && response.state) currentState = response.state;
  busy = false;
  render();
  if (!wasRunning) poll();
}

async function onLanguageClick(event) {
  const button = event.currentTarget;
  const lang = button.dataset.lang === 'sub' ? 'sub' : 'dub';
  if (currentState && currentState.prefs && currentState.prefs.lang === lang) return;
  const response = await sendMessage({ type: 'RN_SET_LANG', lang });
  if (response && response.ok && response.state) {
    currentState = response.state;
    render();
  }
}

$('primary').addEventListener('click', onPrimaryClick);
for (const button of document.querySelectorAll('.seg button')) {
  button.addEventListener('click', onLanguageClick);
}

(async () => {
  try {
    const data = await chrome.storage.local.get('ral_state');
    if (data && data.ral_state) {
      currentState = data.ral_state;
      render();
    } else {
      render();
    }
  } catch {
    render();
  }
  await poll();
  render();
  setInterval(async () => {
    await poll();
    render();
  }, 1000);
})();
