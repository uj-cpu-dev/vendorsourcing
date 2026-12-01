import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronsLeft, ChevronsRight, LayoutDashboard, Newspaper, Search, Settings as Cog, Users, Zap, ListChecks, ShieldCheck } from 'lucide-react';
import { WorkerDot } from './worker';

/**
 * The application shell.
 *
 * Two structural ideas, both borrowed from the reference and both cheap:
 *
 * THE APP FLOATS IN A FRAME. The whole interface sits in a rounded white
 * container inset on a grey page. It does more for "this is a considered
 * product" than any colour choice, because it says the app has edges — it is
 * an object on a desk rather than a document that ran to the window.
 *
 * THE SIDEBAR IS SECTIONED. A flat list of five is a list; three labelled
 * groups is an information architecture, and it stays legible at fifteen
 * items where a flat list stops being scannable at about eight.
 *
 * The rail is light with a near-black active pill. A dark rail fights the
 * frame: an inset white card butted against a dark column reads as two
 * unrelated surfaces rather than one object.
 */

export type TabId = 'overview' | 'vendors' | 'search' | 'news' | 'settings' | 'queue' | 'mx';

interface NavItem {
  id: TabId; label: string; Icon: typeof Users; hint: string;
}

/** Grouped by what you are DOING, not by how often. "Work" is the job;
 *  "General" is everything you configure once and forget. */
const GROUPS: { label: string; items: NavItem[] }[] = [
  {
    label: 'Main menu',
    items: [
      { id: 'overview', label: 'Overview', Icon: LayoutDashboard,
        hint: 'Your numbers at a glance' },
      { id: 'vendors', label: 'Contractors', Icon: Users,
        hint: 'Everyone we have found' },
      { id: 'queue', label: 'Queue', Icon: ListChecks,
        hint: 'Sites waiting to be read' },
      { id: 'mx', label: 'MX resolver', Icon: ShieldCheck,
        hint: 'which of a harvest list can receive mail' },
      { id: 'search', label: 'Sourcing', Icon: Search,
        hint: 'Go and find more' },
    ],
  },
  {
    label: 'General',
    items: [
      { id: 'news', label: 'Market news', Icon: Newspaper,
        hint: 'What is happening in housing' },
      { id: 'settings', label: 'Settings', Icon: Cog,
        hint: 'Countries, data protection, markets' },
    ],
  },
];

export default function AppShell({
  tab, onTab, user, onSignOut, title, subtitle, actions, aside, children,
  counts, onSearch, alert,
}: {
  tab: TabId;
  onTab: (t: TabId) => void;
  user: { full_name: string | null; role: string };
  onSignOut: () => void;
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  /** The right-hand rail. Only Overview uses it; every other page declines it
   *  and gets the full width. */
  aside?: ReactNode;
  children: ReactNode;
  /** Badge numbers per tab. Absent means no badge — not a zero. */
  counts?: Partial<Record<TabId, number>>;
  /** Opens the command palette. Null hides the search field entirely rather
   *  than showing a box that does nothing. */
  onSearch?: () => void;
  /** The card at the foot of the rail. Null when there is nothing to say —
   *  a permanent promo box is furniture people stop seeing. */
  alert?: { title: string; body: string; cta: string; onClick: () => void } | null;
}) {
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem('vs.nav') === 'collapsed'; } catch { return false; }
  });
  const [mobileOpen, setMobileOpen] = useState(false);

  const toggle = () => {
    setCollapsed((c) => {
      const next = !c;
      try { localStorage.setItem('vs.nav', next ? 'collapsed' : 'open'); }
      catch { /* private browsing */ }
      return next;
    });
  };

  useEffect(() => { setMobileOpen(false); }, [tab]);

  /**
   * A new page starts at the top.
   *
   * `<main>` is the only scroll region in the app (index.css), and React
   * reuses that DOM node across tab changes — which is what makes the tab
   * switch fast, and also why the scroll offset survived it. Land halfway
   * down Contractors, switch to Settings, and you arrive halfway down
   * Settings looking at a form with no heading above it.
   *
   * `scrollTop = 0` rather than `scrollTo({behavior:'smooth'})`: smooth would
   * animate a scroll through content the person never asked to see, and on a
   * long page it takes longer than reading the heading would have.
   *
   * Keyed on `tab`, so it does not fire on the ten-second worker poll or on a
   * filter change — only when the page itself changes.
   */
  const scroller = useRef<HTMLElement>(null);
  useEffect(() => { scroller.current?.scrollTo({ top: 0 }); }, [tab]);

  return (
    // The frame. `p-0` below `lg` because a 24px inset on a phone is 48px of
    // screen spent on decoration.
    //
    // `h-full` rather than `h-screen`: index.css pins html/body/#root to the
    // real viewport height, and 100% of a known height is exact where 100vh is
    // an approximation that browser chrome makes wrong. That difference is
    // what put a second scrollbar on the document.
    <div className="h-full overflow-hidden bg-frame p-0 lg:p-5">
      <div className="app-frame flex h-full overflow-hidden bg-white lg:rounded-3xl
                      lg:shadow-[0_1px_2px_rgba(17,24,39,0.04),0_12px_32px_-12px_rgba(17,24,39,0.12)]">

        {/* ----------------------------------------------------- sidebar */}
        {mobileOpen && (
          <div onClick={() => setMobileOpen(false)}
               className="nav-scrim fixed inset-0 z-40 bg-ink-900/40 lg:hidden" />
        )}

        <aside className={`fixed inset-y-0 left-0 z-50 flex w-[260px] shrink-0 flex-col
                           border-r border-ink-200 bg-white transition-[width] duration-150
                           lg:static lg:translate-x-0
                           ${collapsed ? 'lg:w-[76px]' : 'lg:w-[260px]'}
                           ${mobileOpen ? 'translate-x-0' : '-translate-x-full'}`}>

          <div className="flex h-[68px] shrink-0 items-center gap-2.5 px-5">
            <span aria-hidden
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl
                             bg-brand-600 text-white">
              <Zap size={17} strokeWidth={2.5} fill="currentColor" />
            </span>
            {!collapsed && (
              <span className="truncate text-[17px] font-semibold tracking-[-0.02em]
                               text-ink-900">
                MiniMax
              </span>
            )}
          </div>

          {/* Search. A field, not an icon — the ⌘K hint is the entire reason
              anyone discovers a command palette exists. */}
          {onSearch && !collapsed && (
            <div className="px-4 pb-3">
              <button onClick={onSearch}
                      className="flex h-9 w-full items-center gap-2 rounded-xl border
                                 border-ink-200 bg-ink-50 px-3 text-left text-[13px]
                                 text-ink-400 transition-colors duration-150
                                 hover:border-ink-300 hover:bg-white">
                <Search size={14} aria-hidden className="shrink-0" />
                <span className="flex-1 truncate">Search</span>
                <kbd className="rounded border border-ink-200 bg-white px-1.5 py-0.5
                                text-[10px] font-medium text-ink-400">⌘K</kbd>
              </button>
            </div>
          )}

          <nav className="flex-1 overflow-y-auto px-3" aria-label="Sections">
            {GROUPS.map((g) => (
              <div key={g.label} className="mb-5">
                {!collapsed && (
                  <p className="mb-1.5 px-3 text-[11px] font-semibold uppercase
                                tracking-[0.06em] text-ink-300">
                    {g.label}
                  </p>
                )}
                <div className="space-y-0.5">
                  {g.items.map(({ id, label, Icon, hint }) => {
                    const on = tab === id;
                    const n = counts?.[id];
                    return (
                      <button
                        key={id}
                        onClick={() => onTab(id)}
                        data-tour={id === 'search' ? 'new-search' : undefined}
                        aria-current={on ? 'page' : undefined}
                        title={collapsed ? `${label} — ${hint}` : undefined}
                        className={`flex h-10 w-full items-center gap-3 rounded-xl px-3
                                    text-[14px] font-medium transition-colors duration-150 ${
                          on ? 'bg-ink-900 text-white'
                             : 'text-ink-600 hover:bg-ink-100 hover:text-ink-900'} ${
                          collapsed ? 'justify-center px-0' : ''}`}>
                        <Icon size={17} aria-hidden className="shrink-0" />
                        {!collapsed && (
                          <>
                            <span className="flex-1 truncate text-left">{label}</span>
                            {n !== undefined && (
                              <span className={`nums shrink-0 rounded-full px-1.5 py-0.5
                                                text-[11px] font-semibold ${
                                on ? 'bg-white/15 text-white' : 'bg-ink-100 text-ink-500'}`}>
                                {n.toLocaleString('en-US')}
                              </span>
                            )}
                          </>
                        )}
                        {collapsed && <span className="sr-only">{label}</span>}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </nav>

          {/* The foot of the rail. Only rendered when there is something worth
              saying — a permanent promo card is furniture people stop seeing,
              which means the one time it matters they will not read it. */}
          {alert && !collapsed && (
            <div className="px-4 pb-3">
              <div className="rounded-2xl bg-gradient-to-br from-brand-600 to-brand-700
                              p-4 text-white">
                <p className="text-[13px] font-semibold">{alert.title}</p>
                <p className="mt-1 text-[12px] leading-snug text-white/75">{alert.body}</p>
                <button onClick={alert.onClick}
                        className="mt-3 w-full rounded-lg bg-white px-3 py-1.5 text-[12px]
                                   font-semibold text-brand-700 transition
                                   hover:bg-white/90 active:scale-[0.98]">
                  {alert.cta}
                </button>
              </div>
            </div>
          )}

          <div className="shrink-0 border-t border-ink-100 p-3">
            <div className={`mb-1 flex items-center gap-2.5 rounded-xl px-2 py-2 ${
              collapsed ? 'justify-center' : ''}`}>
              <span aria-hidden
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full
                               bg-ink-900 text-[12px] font-semibold text-white">
                {(user.full_name ?? 'A').slice(0, 1).toUpperCase()}
              </span>
              {!collapsed && (
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-medium text-ink-900">
                    {user.full_name ?? 'Admin'}
                  </span>
                  <button onClick={onSignOut}
                          className="text-[11px] text-ink-400 transition-colors
                                     hover:text-ink-900">
                    Sign out
                  </button>
                </span>
              )}
            </div>

            <button onClick={toggle}
                    aria-label={collapsed ? 'Expand the menu' : 'Collapse the menu'}
                    className={`hidden h-9 w-full items-center gap-3 rounded-xl px-3
                                text-[13px] font-medium text-ink-400
                                transition-colors duration-150 hover:bg-ink-100
                                hover:text-ink-900 lg:flex ${
                      collapsed ? 'justify-center px-0' : ''}`}>
              {collapsed
                ? <ChevronsRight size={16} aria-hidden />
                : <><ChevronsLeft size={16} aria-hidden /> Collapse</>}
            </button>
          </div>
        </aside>

        {/* ------------------------------------------------------- main */}
        <div className="flex min-w-0 flex-1 flex-col">

          <header className="flex h-[68px] shrink-0 items-center gap-4 px-6 lg:px-8">
            <button onClick={() => setMobileOpen(true)} aria-label="Open the menu"
                    className="rounded-lg p-2 text-ink-500 hover:bg-ink-100 lg:hidden">
              <span aria-hidden
                    className="block h-0.5 w-5 bg-current
                               shadow-[0_6px_0_currentColor,0_-6px_0_currentColor]" />
            </button>

            <div className="min-w-0">
              <h1 className="truncate text-[22px] font-semibold leading-tight
                             tracking-[-0.02em] text-ink-900">
                {title}
              </h1>
              {subtitle && (
                <p className="truncate text-[13px] text-ink-500">{subtitle}</p>
              )}
            </div>

            <div className="ml-auto flex shrink-0 items-center gap-3">
              <WorkerDot />
              {actions}
            </div>
          </header>

          {/* The one scroll region in the application — see index.css. */}
          <main ref={scroller}
                className="min-h-0 flex-1 overflow-y-auto px-6 pb-8 lg:px-8">
            <div className={`mx-auto flex max-w-[1440px] flex-col gap-6
                             ${aside ? 'xl:flex-row' : ''}`}>
              <div className="min-w-0 flex-1">{children}</div>
              {aside && (
                <div className="w-full shrink-0 space-y-6 xl:w-[320px]">{aside}</div>
              )}
            </div>
          </main>
        </div>
      </div>
    </div>
  );
}

/**
 * A panel: the aside's card.
 *
 * Distinct from `ChartCard` in the kit only by header weight — this one is for
 * supporting content, so its title is smaller and it carries no actions slot.
 */
export function Panel({ title, hint, actions, children, className = '', pad = true }: {
  title?: string; hint?: string; actions?: ReactNode;
  children: ReactNode; className?: string; pad?: boolean;
}) {
  return (
    <section className={`card ${className}`}>
      {(title || actions) && (
        <header className="flex items-center gap-3 px-5 pt-5">
          <div className="min-w-0">
            {title && (
              <h2 className="truncate text-[14px] font-semibold tracking-[-0.01em]
                             text-ink-900">
                {title}
              </h2>
            )}
            {hint && <p className="mt-0.5 truncate text-[12px] text-ink-400">{hint}</p>}
          </div>
          {actions && <div className="ml-auto shrink-0">{actions}</div>}
        </header>
      )}
      <div className={pad ? 'p-5' : ''}>{children}</div>
    </section>
  );
}
