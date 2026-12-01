import { useEffect, useState } from 'react';
import type { TabId } from '../components/AppShell';

/**
 * The URL is the tab. Forty lines, no library.
 *
 * Until now the tab lived in `useState('overview')` and the URL never
 * changed, so refresh did not "redirect to the homepage" — it re-mounted a
 * component whose initial state was Overview. Nothing was broken; there was
 * simply no routing at all.
 *
 * WHY NOT REACT ROUTER: five flat tabs with no nesting, no route params and
 * no loaders. Router is ~7 kB gzipped to do `pathname -> string`, and the
 * matching we need is one lookup in a table. When the first nested route
 * appears (a contractor at its own URL) that trade flips and we should adopt
 * it — this file is deliberately shaped so that swap is a morning's work.
 *
 * WHY NOT THE HASH: Sourcing's step rail already uses `#step-1` anchors to
 * scroll between the four cards. A hash router would fight them for the same
 * part of the URL. Caddy already sends unknown paths to index.html
 * (`try_files {path} /index.html` in infra/Caddyfile), so real paths work on
 * refresh with no server change.
 */

/** Public URL per tab, in the product's own words rather than the code's.
 *  `search` is the internal id; `/sourcing` is what the tab is called. */
const PATHS: Record<TabId, string> = {
  overview: '/overview',
  vendors:  '/contractors',
  search:   '/sourcing',
  news:     '/news',
  settings: '/settings',
  queue: '/queue',
  mx: '/mx-resolver',
};

const BY_PATH = new Map<string, TabId>(
  (Object.entries(PATHS) as [TabId, string][]).map(([tab, path]) => [path, tab]));

export const pathFor = (tab: TabId) => PATHS[tab];

/**
 * An unknown path falls back to Overview rather than rendering a 404.
 *
 * A bookmark to a tab we later renamed should land somewhere useful, and
 * there is nothing at a wrong URL for someone to fix — this is a five-tab
 * internal tool, not a public site where a 404 carries information.
 */
export function tabForPath(pathname: string): TabId {
  const clean = pathname.replace(/\/+$/, '') || '/';
  return BY_PATH.get(clean) ?? 'overview';
}

/**
 * Tab state, backed by the address bar.
 *
 * Gives three things the old `useState` could not: refresh keeps your place,
 * the browser's back button walks the tabs you visited, and a URL can be
 * pasted to a colleague.
 */
export function useRoute(): [TabId, (t: TabId) => void] {
  const [tab, setTab] = useState<TabId>(() => tabForPath(window.location.pathname));

  // Normalise on first load so `/` and `/nonsense` become `/overview` in the
  // bar. replaceState, not pushState — landing on the app should not leave a
  // history entry that Back returns you to.
  useEffect(() => {
    const want = PATHS[tabForPath(window.location.pathname)];
    if (window.location.pathname !== want) {
      window.history.replaceState({}, '', want + window.location.search);
    }
  }, []);

  // The browser's own back and forward buttons.
  useEffect(() => {
    const onPop = () => setTab(tabForPath(window.location.pathname));
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const go = (next: TabId) => {
    setTab(next);
    if (window.location.pathname !== PATHS[next]) {
      // pushState here, so Back returns to the previous TAB. This is the
      // whole of the "add a back button" request: the browser's own control
      // now does the right thing, which beats a button in the header that
      // does the same job in a place people do not look for it.
      window.history.pushState({}, '', PATHS[next]);
    }
  };

  return [tab, go];
}
