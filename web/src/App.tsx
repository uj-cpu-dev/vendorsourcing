import { useCallback, useEffect, useState } from 'react';
import { getUser, logout, restoreSession, subscribeAuth, type User } from './api';
import Login from './screens/Login';
import Settings from './screens/Settings';
import NewSearch from './screens/NewSearch';
import Vendors from './screens/Vendors';
import News from './screens/News';
import { WorkerAlert } from './components/worker';
import AppShell from './components/AppShell';
import { useRoute } from './lib/route';
import Overview from './screens/Overview';
import Queue from './screens/Queue';
import MxResolver from './screens/MxResolver';
import RobotWidget from './components/RobotWidget';
import StickyNotes from './components/StickyNotes';
import ActivityFeed from './components/ActivityFeed';
import { Spinner } from './components/ui';
import Tour, { hasSeenTour } from './components/Tour';
import type { StartedSearch, Usage } from './types';
import { api } from './api';

/**
 * The app is a shell plus a page.
 *
 * Nav, page chrome and layout now live in AppShell; this file decides which
 * page is showing and holds the handful of pieces of state that outlive one.
 *
 * Overview is the new home. The four account numbers moved there from the
 * sticky bar that used to sit under the header on every screen — two stacked
 * sticky rows cost 100px of every page and left the dead band under them that
 * prompted this rebuild.
 *
 * Coverage is still gone: adding a market and searching it were two pages for
 * one decision. Sourcing does both; what is left is configuration, in Settings.
 */

export default function App() {
  const [user, setUser] = useState<User | null>(getUser());
  const [booting, setBooting] = useState(true);
  // The tab lives in the URL now, so refresh keeps your place and Back walks
  // the tabs. See web/src/lib/route.ts.
  const [tab, setTab] = useRoute();
  const [watchJobId, setWatchJobId] = useState<string | null>(null);
  /**
   * What the start actually did, kept for one banner.
   *
   * start_search returns how many markets it created and how many searches it
   * sized the run to — facts the operator cannot recover from anywhere else
   * once the page moves on. Dropping them meant pressing the button and being
   * shown a progress bar with no statement of what was agreed to.
   */
  const [started, setStarted] = useState<StartedSearch | null>(null);
  /**
   * The first-visit tour. Deliberately gated on `user` as well as the flag:
   * running it over the login screen would highlight elements that are not
   * there yet, and the check happens once rather than on every render.
   */
  /**
   * Usage lives here rather than in Overview because two children need it —
   * the metric tiles and the robot widget in the aside. Fetching it twice
   * would show two numbers that briefly disagree.
   */
  const [usage, setUsage] = useState<Usage | null>(null);
  useEffect(() => {
    if (!user) return;
    const load = () => { void api<Usage>('/api/usage').then(setUsage, () => {}); };
    load();
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, [user]);

  const [tour, setTour] = useState(false);
  useEffect(() => {
    if (!user || hasSeenTour()) return;
    /**
     * Wait for the page to actually have content before pointing at it.
     *
     * A fixed 600ms timer was a guess, and on a slow load it fired over an
     * empty table — the tour then measured elements that were not there yet
     * and drew its card in the wrong place. Polling for the anchor is honest:
     * start when there is something to describe, give up after ten seconds.
     */
    let tries = 0;
    const id = setInterval(() => {
      if (document.querySelector('[data-tour="list-head"]')) {
        clearInterval(id);
        setTour(true);
      } else if (++tries > 20) {
        clearInterval(id);
      }
    }, 500);
    return () => clearInterval(id);
  }, [user]);

  useEffect(() => subscribeAuth(setUser), []);

  useEffect(() => {
    // A stored refresh token becomes a session, or it does not and we show the
    // login form. Either way the app must not flash the wrong screen first.
    void restoreSession().finally(() => setBooting(false));
  }, []);

  // Starting a search drops you back on Contractors, where the progress panel
  // is — the results land in that list, so that is where you want to be.
  const startedJob = useCallback((s: StartedSearch) => {
    setStarted(s);
    setWatchJobId(s.job_id);
    setTab('vendors');
  }, []);

  if (booting) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner label="Loading…" />
      </div>
    );
  }
  if (!user) return <Login />;

  const isAdmin = user.role === 'admin';

  const page = {
    overview: 'Overview',
    vendors:  'Contractors',
    search:   'Sourcing',
    news:     'Market news',
    settings: 'Settings',
    queue: 'Queue',
    mx: 'MX resolver',
  }[tab];

  const subtitle = {
    overview: 'Where everything stands right now',
    vendors:  'Everyone we have found, and where each of them is up to',
    search:   'Pick a trade and a place. Nothing is spent until you press the button.',
    news:     'Housing stories worth knowing about',
    settings: 'Countries, data protection and your markets',
    queue: 'Sites waiting to be read. Free — these are websites, not searches.',
    mx: 'Which of a harvest list can actually receive mail. The file stays on your machine.',
  }[tab];

  return (
    <AppShell tab={tab} onTab={setTab} user={user} onSignOut={() => void logout()}
              title={page} subtitle={subtitle}
              // Badges only where a number means something. A "3" beside
              // Settings would be a count of nothing.
              counts={usage ? { vendors: usage.emails.companies } : undefined}
              // The rail's foot card appears only when the budget is genuinely
              // low. A permanent promo box is furniture people stop seeing,
              // which means the one time it matters they will not read it.
              alert={usage && usage.queries.remaining < 150 ? {
                title: 'Search budget is low',
                body: `${usage.queries.remaining} of ${usage.queries.budget} left this month.`,
                cta: 'Review spending',
                onClick: () => setTab('settings'),
              } : null}
              // Only Overview takes the third column. Every other page
              // declines it and gets the full width — which is the whole
              // reason the shell makes it optional.
              aside={tab === 'overview' ? (
                <>
                  <RobotWidget usage={usage} />
                  <StickyNotes />
                  <ActivityFeed onOpen={() => setTab('vendors')} />
                </>
              ) : undefined}>

      {tour && <Tour onClose={() => setTour(false)} />}

      <WorkerAlert />

      {tab === 'vendors' && started && watchJobId === started.job_id && (
        <div className="mb-4 rounded-2xl border border-brand-200 bg-brand-50 p-3.5
                        text-sm text-brand-900">
          <p className="font-medium">Search started.</p>
          <p className="mt-0.5">
            {started.new_towns > 0 && (
              <>Created <strong className="nums">{started.new_towns}</strong>{' '}
                new {started.new_towns === 1 ? 'market' : 'markets'}. </>
            )}
            Running <strong className="nums">{started.searches}</strong>{' '}
            {started.searches === 1 ? 'search' : 'searches'}
            {' '}({started.queries_granted} queries reserved).
            {started.capped_by === 'target' &&
              ' Sized to your email target — the rest stays queued for next time.'}
            {started.capped_by === 'budget' &&
              ' Capped by this month\u2019s budget — the rest stays queued.'}
          </p>
        </div>
      )}

      {tab === 'overview' && <Overview onGo={setTab} usage={usage} />}
      {tab === 'vendors'  && (
        <Vendors isAdmin={isAdmin} watchJobId={watchJobId}
                 onCloseWatch={() => { setWatchJobId(null); setStarted(null); }} />
      )}
      {tab === 'search'   && <NewSearch isAdmin={isAdmin} onStarted={startedJob} />}
      {tab === 'news'     && <News />}
      {tab === 'queue'     && <Queue />}
      {tab === 'mx' && <MxResolver />}
      {tab === 'settings' && <Settings isAdmin={isAdmin} />}
    </AppShell>
  );
}
