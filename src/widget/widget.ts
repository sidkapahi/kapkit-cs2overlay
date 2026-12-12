import { initOverlayAnalytics, trackOverlayEvent } from '../shared/analyticsOverlay';
import { classifyFetchError, errorDetail, fetchPremierData, type PremierData } from '../shared/api';
import { fetchFaceitData } from '../shared/faceit';
import { faceitHistoryCount, paramsToConfig } from '../shared/config';
import { loadFont } from '../shared/fonts';
import { renderMessage, renderSkeleton, renderWidget } from '../shared/render';
import { loadSkeletonHint, saveSkeletonHint } from '../shared/skeletonHint';
import {
  advanceSession,
  loadSession,
  readWinLoss,
  saveSession,
  type SessionState,
} from '../shared/session';
import { fetchLive, liveCheckAvailable } from '../shared/live';
import { flagUrl, regionFlagUrl } from '../shared/flags';
import { createNumberAnimator, playIntro } from './animateNumbers';
import { imagesReady, retryFailedImages, warmImages } from './cardImages';
import { watchForNewBuild } from './autoReload';
import { morphCardFrom } from './morphCard';
import { createRankCycle } from './rankCycle';
import { watchObsStreaming } from './obsStreaming';
import './widget.css';

// How often to check stream live status, independent of the (slower) stats
// refresh. Matches finish every 30+ minutes so there's no point polling Leetify
// fast, but we want a go-live / go-offline transition caught quickly. The proxy
// Workers cache their upstream calls, so a 15s (4/min) poll stays cheap even on
// YouTube's tight API quota.
const LIVE_POLL_INTERVAL = 15;

// While the stream is live, the overlay sends a `live_heartbeat` at most this
// often, so a "live now" view in PostHog can list who is streaming with it right
// now (anyone heard from within the last couple of heartbeats).
const LIVE_HEARTBEAT_INTERVAL_MS = 60 * 1000;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The player's own stats from a poll, minus the leaderboard positions (regional,
// country and Challenger rank), which move as other players play.
function statsKey(data: PremierData): string {
  return JSON.stringify({ ...data, regionRank: 0, countryRank: 0, leaderboardPosition: 0 });
}

// What makes the FACEIT rank cycle play: a new match, or the ELO or level
// moving. Not the rest of the payload, which can wobble between polls while
// nothing happened (a just-finished match's stats coming and going as FACEIT
// catches up), and used to replay the cycle every minute on some streams.
function cycleKey(data: PremierData): string {
  return JSON.stringify([data.recentGames[0]?.id ?? '', data.rating, data.skillLevel ?? null]);
}

// A match whose per-match stats this poll couldn't get (FACEIT hasn't got them
// yet, or the lookup failed) keeps the ones an earlier poll did get, so its
// numbers don't drop out and come back between polls.
function keepMatchStats(data: PremierData, prev: PremierData | null): PremierData {
  if (!prev) return data;
  const before = new Map(prev.recentGames.map((g) => [g.id, g]));
  let filled = false;
  const recentGames = data.recentGames.map((g) => {
    const old = g.id ? before.get(g.id) : undefined;
    if (!old) return g;
    const missingStats = g.kills == null && g.deaths == null && old.kills != null;
    const missingElo = g.eloChange == null && old.eloChange != null;
    if (!missingStats && !missingElo) return g;
    filled = true;
    return {
      ...g,
      ...(missingStats
        ? { kills: old.kills, deaths: old.deaths, adr: old.adr, accuracy_head: old.accuracy_head }
        : {}),
      ...(missingElo ? { eloChange: old.eloChange } : {}),
    };
  });
  return filled ? { ...data, recentGames } : data;
}

// An element's box on the page ignoring any transform on it (centred origin).
function layoutRect(el: HTMLElement): DOMRect {
  const r = el.getBoundingClientRect();
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  return new DOMRect(r.left + (r.width - w) / 2, r.top + (r.height - h) / 2, w, h);
}

// The last card each player got, per provider, shown on a load where the API
// fails so a reload never puts an error on stream for a passing outage.
const LAST_CARD_PREFIX = 'cs2overlay:lastcard';
const FIRST_LOAD_RETRY_MS = 15000;

function saveLastCard(steamId: string, provider: string, data: PremierData): void {
  try {
    localStorage.setItem(`${LAST_CARD_PREFIX}:${provider}:${steamId}`, JSON.stringify(data));
  } catch {
    // Storage blocked or full: a failed first load just keeps the skeleton.
  }
}

function loadLastCard(steamId: string, provider: string): PremierData | null {
  try {
    const raw = localStorage.getItem(`${LAST_CARD_PREFIX}:${provider}:${steamId}`);
    const data = raw ? (JSON.parse(raw) as PremierData) : null;
    return data && typeof data.name === 'string' && Array.isArray(data.recentGames) ? data : null;
  } catch {
    return null;
  }
}

async function init() {
  const container = document.getElementById('app')!;
  const params = new URLSearchParams(window.location.search);
  const config = paramsToConfig(params);

  // Pull in the chosen Google Font at the chosen weight (Inter is already bundled).
  loadFont(config.font, config.fontWeight);

  if (!config.steamId) {
    container.innerHTML = renderMessage('Error', 'No Steam ID provided.');
    return;
  }

  // Until the first stats arrive, a shimmering skeleton of the card for these
  // settings. It's sized from this player's last load where there was one, so
  // a refresh or a new-deploy reload shows a skeleton the card's exact size.
  const hint = loadSkeletonHint(config.steamId, config.provider);
  container.innerHTML = renderSkeleton(config, hint);
  // Start fetching the flags we expect while the stats load, so the real card
  // doesn't come in with an empty flag; retry any card image that fails.
  if (config.provider === 'faceit' && hint) {
    warmImages([flagUrl(hint.country), regionFlagUrl(hint.region)]);
  }
  retryFailedImages(container);

  // Session-scoped W/L is active only when a live channel is set *and* that
  // platform's proxy is configured; otherwise the pills keep their default
  // rolling-window behaviour.
  const sessionMode =
    !!config.livePlatform &&
    !!config.liveChannel &&
    liveCheckAvailable(config.livePlatform);
  let sessionState: SessionState = sessionMode
    ? loadSession(config.steamId, config.livePlatform, config.liveChannel)
    : { live: false, preSessionIds: [], results: {} };

  // Overlay analytics: cookieless (no cookies, no storage, no consent banner on
  // stream). One overlay_active per load counts active overlays; go-live
  // sessions and fetch errors are tracked below. Cookieless means loads aren't
  // linked across sessions, so these are counts, not unique-user figures.
  initOverlayAnalytics();
  trackOverlayEvent('overlay_active', {
    live: sessionMode,
    platform: sessionMode ? config.livePlatform : '',
  });
  // Anonymous "this overlay is on a live stream" pings, from OBS's own
  // streaming status, so streams without a channel set are counted too.
  watchObsStreaming({
    live: sessionMode,
    platform: sessionMode ? config.livePlatform : '',
  });
  // Latest stats payload and latest known live status, updated by two separate
  // pollers and reconciled by render().
  let lastData: PremierData | null = null;
  let lastLive: boolean | null = null;
  // The stream's category from the latest live check ('' if unknown), sent on
  // the live analytics events so PostHog's Live Now tile can keep to CS2.
  let lastCategory = '';
  // When the last stats refresh was *kicked off* (ms epoch). Used to throttle the
  // wake-driven catch-up refreshes below so they don't stack on the interval or
  // on each other while still recovering promptly after the timer was frozen.
  let lastStatsAttempt = 0;
  // Tracks fetch health so an outage fires overlay_error once (on the failing
  // transition), not on every poll while Leetify stays down.
  let statsHealthy = true;
  // When the last live_heartbeat went out (ms epoch); 0 = none this load.
  let lastHeartbeat = 0;
  // The markup last written to the page. render() runs on every live/stats poll,
  // so skipping identical markup keeps an in-flight number animation (and the
  // images) from being torn down when nothing actually changed.
  let lastHtml = '';
  // Rolls each changed number from its previous value instead of swapping it.
  const animateNumbers = createNumberAnimator();
  // FACEIT: steps the name through the regional and country ranks.
  const rankCycle = createRankCycle(container);
  // The stats the last poll brought (see statsKey); empty until the first one.
  let lastStatsKey = '';

  // Renders whatever we currently know. In session mode it advances the session
  // from the newest live status + matches, then overrides the W/L pills with the
  // session record (falling back to the rolling window before the first stream).
  function render() {
    if (!lastData) return;
    let data = lastData;
    if (sessionMode) {
      const wasLive = sessionState.live;
      sessionState = advanceSession(sessionState, lastLive, lastData.recentGames, lastData.rating);
      // A false→true flip is a fresh stream session starting; count it once.
      // (An OBS source refresh reloads the persisted live=true state, so it
      // won't re-fire — we count real go-live transitions, not refreshes.)
      const liveProps = {
        platform: config.livePlatform,
        channel: config.liveChannel,
        category: lastCategory,
      };
      if (!wasLive && sessionState.live) {
        trackOverlayEvent('live_session_started', liveProps);
      }
      // Heartbeat while live, throttled by time rather than a timer: render()
      // runs on every live/stats poll, and OBS can freeze a hidden source's
      // timers, so this also resumes on the wake-driven refreshes.
      if (sessionState.live && Date.now() - lastHeartbeat >= LIVE_HEARTBEAT_INTERVAL_MS) {
        lastHeartbeat = Date.now();
        trackOverlayEvent('live_heartbeat', liveProps);
      }
      saveSession(config.steamId, config.livePlatform, config.liveChannel, sessionState);
      const wl = readWinLoss(sessionState);
      if (wl.mode === 'session') {
        data = { ...lastData, wins: wl.wins, losses: wl.losses };
      }
      // Live-session mode scopes the loss/gain to the stream too, so it tracks the
      // W/L toggle: the change pill shows the rating gained/lost this stream —
      // current − the go-live snapshot — for both providers. (In total mode
      // there's no snapshot, so the pill keeps the API's rolling-window diff:
      // FACEIT's session swing / Premier's last-match swing.)
      if (sessionState.startRating != null && lastData.rating != null) {
        data = { ...data, ratingDiff: lastData.rating - sessionState.startRating };
      }
    }
    const html = renderWidget(config, data);
    if (html === lastHtml) return;
    // The first real render (lastHtml still empty) also plays the entrance.
    const first = !lastHtml;
    lastHtml = html;
    const skeleton = first ? container.querySelector<HTMLElement>('.is-skeleton') : null;
    // Its layout box, without the scale its own entrance may still be applying.
    const skeletonRect = skeleton ? layoutRect(skeleton) : undefined;
    container.innerHTML = html;
    if (first) {
      // Taking over from the skeleton: the card is already up, so it morphs to
      // its real size and only its contents play the entrance.
      container.classList.toggle('from-skeleton', !!skeleton);
      playIntro(container);
      const widget = container.querySelector<HTMLElement>('.widget');
      if (widget && skeletonRect) morphCardFrom(widget, skeletonRect);
    } else {
      rankCycle.restore();
    }
    animateNumbers(container);
  }

  const fetchStats = () =>
    config.provider === 'faceit'
      ? fetchFaceitData(config.steamId, faceitHistoryCount(config))
      : fetchPremierData(config.steamId);

  async function updateStats() {
    lastStatsAttempt = Date.now();
    let lastError: unknown;
    // Retry once after a short backoff before declaring an outage. A lone
    // failure on a single poll — a transient network blip or a proxy cold start,
    // both common in OBS's browser source — shouldn't count as an error episode;
    // only a failure that survives the retry is treated as real.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fresh = await fetchStats();
        // A poll that comes back with no matches when the last one had them is
        // a failed FACEIT/Leetify lookup, not the player's history vanishing.
        // Rendering it blanked every stat and the history strip for a minute and
        // then animated them all back in, so treat it as a failed poll and keep
        // the card as it is.
        if (lastData?.recentGames.length && !fresh.recentGames.length) {
          throw new Error('API error: poll came back without matches');
        }
        const data = keepMatchStats(fresh, lastData);
        const key = statsKey(data);
        const played = !!lastData && cycleKey(data) !== cycleKey(lastData);
        // The leaderboard positions (Challenger #, regional and country rank)
        // drift by a place or two as other players play. They stay frozen
        // between the player's own games and only move when a poll brings new
        // stats of theirs, like everything else on the card (Sid, 2026-10-23).
        const changed = !!lastStatsKey && key !== lastStatsKey;
        lastData =
          lastData && !changed
            ? {
                ...data,
                regionRank: lastData.regionRank,
                countryRank: lastData.countryRank,
                leaderboardPosition: lastData.leaderboardPosition,
              }
            : data;
        lastStatsKey = key;
        statsHealthy = true;
        saveSkeletonHint(config.steamId, config.provider, lastData);
        saveLastCard(config.steamId, config.provider, lastData);
        // The first real card waits (briefly) for its flag and avatar, so they
        // come in with the intro instead of popping in after it.
        if (!lastHtml) await imagesReady(renderWidget(config, lastData));
        render();
        // The rank cycle only plays when a poll brings new stats of the
        // player's own: not on the page load (a reload, or the auto-reload onto
        // a new build) and not on polls where nothing moved (Sid, 2026-10-15).
        // Only a new match or an ELO / level move counts (see cycleKey).
        if (played) rankCycle.play();
        return;
      } catch (e) {
        lastError = e;
        if (attempt === 0) await delay(2000);
      }
    }
    // Both attempts failed — a genuine outage. Fire once per episode (on the
    // healthy→failing transition), so a sustained outage doesn't emit an event
    // on every refresh. `detail` and `provider` make an otherwise-opaque
    // `other`/`network_error` diagnosable.
    if (statsHealthy) {
      trackOverlayEvent('overlay_error', {
        reason: classifyFetchError(lastError),
        detail: errorDetail(lastError),
        provider: config.provider,
      });
    }
    statsHealthy = false;
    // Keep the last good render if we already have one.
    if (lastData) return;
    // First load, and the API is down, rate-limiting us or unreachable (all
    // passing): show the card this player had last time instead of an error,
    // so a reload or new-deploy reload during a Leetify/FACEIT hiccup stays
    // invisible on stream. The next poll brings it up to date.
    const reason = classifyFetchError(lastError);
    const passing = reason === 'api_5xx' || reason === 'api_rate_limited' || reason === 'network_error';
    const saved = passing ? loadLastCard(config.steamId, config.provider) : null;
    if (saved) {
      lastData = saved;
      lastStatsKey = statsKey(saved);
      await imagesReady(renderWidget(config, saved));
      render();
      return;
    }
    if (passing) {
      // Nothing saved yet: keep the skeleton up and try again soon rather than
      // putting an error on stream.
      setTimeout(() => {
        if (!lastData) updateStats();
      }, FIRST_LOAD_RETRY_MS);
      return;
    }
    container.innerHTML = renderMessage(
      'Error',
      lastError instanceof Error ? lastError.message : 'Failed to fetch',
    );
  }

  async function updateLive() {
    const status = await fetchLive(config.livePlatform, config.liveChannel);
    // null means "unknown" (transient) — leave lastLive as-is so a blip can't be
    // misread as the stream ending.
    if (status !== null) {
      lastLive = status.live;
      lastCategory = status.category;
    }
    render();
  }

  // Kick off the live check first so the very first stats render already knows
  // whether we're live (avoids a flash of the wrong W/L).
  if (sessionMode) await updateLive();
  await updateStats();

  setInterval(updateStats, config.refreshInterval * 1000);
  if (sessionMode) setInterval(updateLive, LIVE_POLL_INTERVAL * 1000);

  // OBS renders each browser source in Chromium, which aggressively throttles —
  // and can outright freeze — a page's timers while its source is hidden,
  // occluded by another scene, or backgrounded. The interval above then stops
  // firing, so the on-screen stats sit frozen at their last values with no
  // error (the fetch code is fine — a manual source refresh always fixes it).
  // Refetch immediately whenever the source comes back to the foreground so the
  // overlay self-heals the way a manual refresh would, with no visible change.
  // The throttle keeps a burst of these events (or one firing right after an
  // interval poll) from hammering the API.
  function refreshOnWake() {
    if (document.visibilityState === 'hidden') return;
    if (Date.now() - lastStatsAttempt < LIVE_POLL_INTERVAL * 1000) return;
    updateStats();
    if (sessionMode) updateLive();
  }
  document.addEventListener('visibilitychange', refreshOnWake);
  // `pageshow` covers a restore from the bfcache; `focus`/`online` cover the
  // browser-tab and Streamlabs cases where visibilitychange may not fire.
  window.addEventListener('pageshow', refreshOnWake);
  window.addEventListener('focus', refreshOnWake);
  window.addEventListener('online', refreshOnWake);

  // Reload onto a new deploy when one goes live.
  watchForNewBuild(container);
}

init();
