import { useEffect, useState } from 'react';

/**
 * Theme switching, in one attribute.
 *
 * `document.documentElement.dataset.theme` is the whole mechanism. Every
 * colour utility Tailwind v4 emits is a `var(--color-*)` reference, so a
 * scoped variable block in index.css re-skins the product without a single
 * component knowing a theme exists.
 *
 * WHY NOT THE DATABASE: this is a per-viewer preference on a preview, and a
 * migration for it would be a schema change we might delete next week. It
 * lives in localStorage, plus a `?theme=` parameter so a link can carry it —
 * which is what the execs actually need to show stakeholders.
 *
 * The consequence, stated plainly because someone will hit it: the choice is
 * per browser. Demo on a different laptop and you flip it again, or open the
 * shared link.
 */

export const THEMES = ['default', 'neon'] as const;
export type Theme = (typeof THEMES)[number];

const KEY = 'vs.theme';

const isTheme = (v: unknown): v is Theme =>
  typeof v === 'string' && (THEMES as readonly string[]).includes(v);

/**
 * What theme to start in.
 *
 * The URL wins over the stored preference, and writes itself to storage —
 * so a shared `?theme=neon` link is sticky for whoever opens it rather than
 * reverting the moment they click a tab.
 */
export function initialTheme(): Theme {
  try {
    const fromUrl = new URLSearchParams(window.location.search).get('theme');
    if (isTheme(fromUrl)) {
      localStorage.setItem(KEY, fromUrl);
      return fromUrl;
    }
    const stored = localStorage.getItem(KEY);
    if (isTheme(stored)) return stored;
  } catch { /* private browsing: fall through to the default */ }
  return 'default';
}

export function applyTheme(t: Theme): void {
  const root = document.documentElement;
  // The default theme carries NO attribute rather than `data-theme="default"`.
  // The base tokens live in :root, so an attribute would be a second name for
  // the same thing — and the CSS would then need two selectors per rule.
  if (t === 'default') delete root.dataset.theme;
  else root.dataset.theme = t;

  // Keep the browser's own furniture in step: form controls, scrollbars and
  // the address-bar tint are drawn by the OS, not by us, and a light
  // scrollbar on a black page is the tell that a dark theme was painted on.
  root.style.colorScheme = t === 'neon' ? 'dark' : 'light';
  document.querySelector('meta[name="theme-color"]')
    ?.setAttribute('content', t === 'neon' ? '#08080B' : '#0D7377');
}

/** One shared value, so the switch in Settings and anything else watching
 *  cannot disagree about which theme is on. */
let current: Theme = 'default';
const listeners = new Set<(t: Theme) => void>();

export function setTheme(t: Theme): void {
  current = t;
  applyTheme(t);
  try { localStorage.setItem(KEY, t); } catch { /* private browsing */ }
  for (const fn of listeners) fn(t);
}

/** Called once at start-up, before the first paint of the app body. */
export function bootTheme(): Theme {
  current = initialTheme();
  applyTheme(current);
  return current;
}

export function useTheme(): [Theme, (t: Theme) => void] {
  const [t, setT] = useState<Theme>(current);
  useEffect(() => {
    listeners.add(setT);
    return () => { listeners.delete(setT); };
  }, []);
  return [t, setTheme];
}

/** A shareable link that opens straight into a theme. */
export const linkFor = (t: Theme) =>
  `${window.location.origin}${window.location.pathname}${t === 'default' ? '' : `?theme=${t}`}`;
