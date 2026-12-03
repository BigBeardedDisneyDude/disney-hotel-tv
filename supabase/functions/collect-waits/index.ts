// Supabase Edge Function: collect-waits
// Deploy with: supabase functions deploy collect-waits
// Then schedule via Supabase Dashboard > Integrations > Cron

import { alertOnFailure } from '../_shared/alerts.ts';
import { isRide } from '../_shared/nonRideFilter.ts';
import { buildLiveByPark, checkRideAlerts, sendDailyHeartbeat } from '../_shared/rideAlerts.ts';
import { PARK_TWID, fetchLiveStatusMap, findStatus } from '../_shared/liveStatus.ts';

const PARKS: Record<string, number> = {
  dl: 16, dca: 17,
  mk: 6, epcot: 5, hs: 7, ak: 8,
};

// Anonymous Gregorian algorithm (Meeus/Jones/Butcher) for Easter Sunday.
// Kept in sync by hand with the identical copy in dh-season.js (no build
// step to share code between browser JS and this Deno function) — see that
// file's header comment for why spring_break is Easter-relative rather
// than a fixed month.
function computeEaster(year: number): Date {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31); // 3 = March, 4 = April
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(year, month - 1, day);
}

// Pacific hour the daily heartbeat (see rideAlerts.ts's sendDailyHeartbeat)
// fires at -- morning, so a missing ping is noticed early in the day rather
// than overnight. Gated to the :00 run only (this function runs every 15
// min via pg_cron) so it's genuinely once/day, not four times.
const HEARTBEAT_HOUR_PT = 8;

const SPRING_BREAK_DAYS_BEFORE_EASTER = 21;
const SPRING_BREAK_DAYS_AFTER_EASTER = 14;

function isSpringBreak(date: Date): boolean {
  const easter = computeEaster(date.getFullYear());
  const dayOnly = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const diffDays = Math.round((dayOnly.getTime() - easter.getTime()) / 86400000);
  return diffDays >= -SPRING_BREAK_DAYS_BEFORE_EASTER && diffDays <= SPRING_BREAK_DAYS_AFTER_EASTER;
}

function getContext(date: Date) {
  const pt = new Date(date.toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
  const month = pt.getMonth() + 1;
  const dow   = pt.getDay();
  const hour  = pt.getHours();

  let season: string;
  if (month === 12 || month === 1)       season = 'holiday';
  else if (month >= 6 && month <= 8)     season = 'summer';
  else if (isSpringBreak(pt))            season = 'spring_break';
  else                                   season = 'regular';

  return {
    day_of_week: dow,
    hour_of_day: hour,
    month,
    is_weekend: dow === 0 || dow === 6,
    season,
  };
}

Deno.serve(async (_req: Request) => {
  const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
  const SUPABASE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

  const now = new Date();
  const ctx = getContext(now);
  const rows: object[] = [];
  // Mirrors `rows` but carries Queue-Times' own per-ride last_updated too --
  // kept entirely separate from `rows` (which gets inserted into wait_times
  // as-is) so checkRideAlerts() can break ties between duplicate same-ride
  // entries without risking an insert error from a field wait_times doesn't
  // have a column for. See rideAlerts.ts's findLive() for why this matters.
  const liveRaw: { park: string; ride_name: string; wait_time: number | null; is_open: boolean; last_updated?: string }[] = [];
  // Every park that failed to fetch is a silent gap in the prediction history
  // unless we surface it — collected here so the response (and therefore any
  // cron/monitoring that checks the status code) can flag it.
  const failedParks: string[] = [];
  let nonRidesSkipped = 0;
  // Rides Queue-Times reported open but with no wait_time number at all --
  // the exact data gap the honesty fix above now stores as null instead of
  // a fabricated 0. Tracked here purely to email a heads-up if it recurs;
  // a real reported 0 (a genuine walk-on) never lands in this list.
  const missingWaitRides: string[] = [];

  for (const [park, parkId] of Object.entries(PARKS)) {
    // A single slow/failed response from Queue-Times shouldn't cost a whole
    // park's 15-minute snapshot — retry like the Supabase insert below does,
    // so a transient blip self-heals instead of showing up as a failed park.
    let data: any;
    let fetchErr: Error | null = null;
    const FETCH_ATTEMPTS = 3;
    for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt++) {
      if (attempt > 1) {
        await new Promise((r) => setTimeout(r, 1500 * (attempt - 1)));
      }
      try {
        const res = await fetch(
          `https://queue-times.com/parks/${parkId}/queue_times.json`,
          { signal: AbortSignal.timeout(8000) }
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        data = await res.json();
        fetchErr = null;
        break;
      } catch (err) {
        fetchErr = err as Error;
        console.error(`Fetch ${park} attempt ${attempt} failed:`, fetchErr.message);
      }
    }
    if (fetchErr) {
      console.error(`Failed to fetch ${park} after ${FETCH_ATTEMPTS} attempts:`, fetchErr.message);
      failedParks.push(park);
      continue;
    }

    // Live per-ride status (OPERATING/DOWN/CLOSED/REFURBISHMENT) from
    // ThemeParks.wiki, feeding ride_downtime_stats -- lets that stat tell a
    // real unscheduled breakdown (DOWN) apart from announced maintenance
    // (REFURBISHMENT), which Queue-Times' plain is_open flag can't do. A
    // failed fetch here is isolated and non-fatal: this run's rows just get
    // status: null, same as any other temporary data gap.
    const statusMap = await fetchLiveStatusMap(PARK_TWID[park]);

    for (const land of data.lands ?? []) {
      for (const ride of land.rides ?? []) {
        if (!isRide(ride.name, park)) {
          nonRidesSkipped++;
          continue;
        }
        rows.push({
          park,
          ride_name:   ride.name,
          // A ride can be is_open:true with no wait_time at all in a given
          // Queue-Times snapshot (upstream data hiccup, not a real walk-on).
          // Store that as null (unknown), never a fabricated 0 -- a real
          // reported 0 is a legit distinct value and must stay 0, but a
          // missing one must never masquerade as a real measurement
          // (predictor-honesty principle: see latest-checkpoint/predictor
          // memory). checkRideAlerts() already skips wait == null, so this
          // also stops phantom "0 min" alert pushes from a data gap.
          wait_time:   ride.is_open ? (typeof ride.wait_time === 'number' ? ride.wait_time : null) : null,
          is_open:     ride.is_open,
          status:      statusMap ? findStatus(statusMap, ride.name) : null,
          recorded_at: now.toISOString(),
          ...ctx,
        });
        liveRaw.push({
          park, ride_name: ride.name, wait_time: ride.wait_time ?? null,
          is_open: ride.is_open, last_updated: ride.last_updated,
        });
        if (ride.is_open && typeof ride.wait_time !== 'number') {
          missingWaitRides.push(`${park}: ${ride.name}`);
        }
      }
    }
  }

  if (nonRidesSkipped > 0) {
    console.log(`Filtered ${nonRidesSkipped} non-ride entries (shows/meets/walkthroughs) before insert`);
  }

  let insertError: string | null = null;
  if (rows.length === 0) {
    console.log('No rows to insert — all parks may have failed');
  } else {
    // The insert occasionally hits a transient Gateway Timeout from Supabase's
    // free-tier infra with no fault of ours — retry a couple of times before
    // treating it as a real failure, so a one-off blip doesn't silently drop
    // a whole 15-minute snapshot.
    const INSERT_ATTEMPTS = 3;
    for (let attempt = 1; attempt <= INSERT_ATTEMPTS; attempt++) {
      if (attempt > 1) {
        await new Promise((r) => setTimeout(r, 1500 * (attempt - 1)));
      }

      try {
        const res = await fetch(`${SUPABASE_URL}/rest/v1/wait_times`, {
          method: 'POST',
          headers: {
            'Content-Type':  'application/json',
            'apikey':        SUPABASE_KEY,
            'Authorization': `Bearer ${SUPABASE_KEY}`,
            'Prefer':        'return=minimal',
          },
          body: JSON.stringify(rows),
        });

        if (res.ok) {
          insertError = null;
          console.log(`✓ Stored ${rows.length} rows at ${now.toISOString()}${attempt > 1 ? ` (attempt ${attempt})` : ''}`);
          break;
        }

        insertError = await res.text();
        console.error(`Supabase insert attempt ${attempt} failed: ${res.status} ${insertError}`);
      } catch (err) {
        insertError = (err as Error).message;
        console.error(`Supabase insert attempt ${attempt} threw: ${insertError}`);
      }
    }
  }

  if (failedParks.length > 0) {
    console.error(`Parks that failed to fetch this run: ${failedParks.join(', ')}`);
  }

  // Favorite-ride wait alerts, using the live waits this run already fetched
  // (no extra API calls). Deliberately isolated with its own try/catch —
  // a bug here should never flip the main pipeline's `ok` status, since
  // alerts are a bonus on top of the actual data collection.
  let alertResult = { checked: 0, fired: 0, staleRemoved: 0 };
  try {
    alertResult = await checkRideAlerts(buildLiveByPark(liveRaw), SUPABASE_URL, SUPABASE_KEY);
    if (alertResult.fired > 0 || alertResult.staleRemoved > 0) {
      console.log(`Ride alerts: checked ${alertResult.checked}, fired ${alertResult.fired}, removed ${alertResult.staleRemoved} stale`);
    }
  } catch (err) {
    console.error('checkRideAlerts threw:', (err as Error).message);
  }

  // Daily heartbeat (see sendDailyHeartbeat's own comment for why): only on
  // this hour's :00 run, so it's once/day, not every 15 minutes.
  const ptMinute = new Date(now.toLocaleString('en-US', { timeZone: 'America/Los_Angeles' })).getMinutes();
  if (ctx.hour_of_day === HEARTBEAT_HOUR_PT && ptMinute === 0) {
    try {
      const heartbeatResult = await sendDailyHeartbeat(SUPABASE_URL, SUPABASE_KEY);
      if (heartbeatResult.sent > 0 || heartbeatResult.staleRemoved > 0) {
        console.log(`Heartbeat: sent ${heartbeatResult.sent}, removed ${heartbeatResult.staleRemoved} stale`);
      }
    } catch (err) {
      console.error('sendDailyHeartbeat threw:', (err as Error).message);
    }
  }

  if (missingWaitRides.length > 0) {
    console.log(`Open rides with no wait_time this run: ${missingWaitRides.join(', ')}`);
    // Own throttle bucket ('collect-waits-missing-wait') so this heads-up
    // never shares/consumes the real pipeline-failure alert's 3-hour window.
    await alertOnFailure(
      'collect-waits-missing-wait',
      'disney-hotel-tv: Queue-Times gave an open ride with no wait number',
      [
        `Time: ${now.toISOString()}`,
        `Affected rides this run: ${missingWaitRides.join(', ')}`,
        `Stored as null (unknown), not 0 -- this is just a heads-up that the data gap is happening again.`,
      ].join('\n'),
      SUPABASE_URL,
      SUPABASE_KEY
    );
  }

  const ok = insertError === null && failedParks.length === 0;

  if (!ok) {
    await alertOnFailure(
      'collect-waits',
      'disney-hotel-tv: collect-waits failed',
      [
        `Time: ${now.toISOString()}`,
        `Rows inserted this run: ${rows.length}`,
        `Failed parks: ${failedParks.length ? failedParks.join(', ') : 'none'}`,
        `Insert error: ${insertError ?? 'none'}`,
      ].join('\n'),
      SUPABASE_URL,
      SUPABASE_KEY
    );
  }

  return new Response(JSON.stringify({
    ok,
    inserted: rows.length,
    failedParks,
    rideAlerts: alertResult,
    ...(insertError ? { insertError } : {}),
  }), {
    status: ok ? 200 : 500,
    headers: { 'Content-Type': 'application/json' },
  });
});
