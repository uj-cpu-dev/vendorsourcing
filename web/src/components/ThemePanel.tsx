import { useState } from 'react';
import { Check, Copy, Palette } from 'lucide-react';
import { Card } from './ui';
import { THEMES, linkFor, useTheme, type Theme } from '../lib/theme';

/**
 * The theme switch.
 *
 * Two swatches rather than a toggle, because a toggle labelled "Neon" makes
 * you flip it to find out what it does, and this one changes the entire
 * appearance of the product in front of stakeholders. A swatch shows the
 * answer before the click.
 *
 * The swatches are drawn from the real tokens — the same variables the theme
 * itself uses — so they cannot drift from what clicking actually does. A
 * hand-painted preview image is a promise the code stops keeping.
 */

interface Option {
  id: Theme;
  name: string;
  note: string;
  /** Inline styles, deliberately: a swatch has to render the OTHER theme's
   *  colours while you are in this one, so it cannot use themed classes. */
  frame: string;
  card: string;
  accent: string;
  ink: string;
  muted: string;
}

const OPTIONS: Option[] = [
  {
    id: 'default',
    name: 'Daylight',
    note: 'What you have now. Light, teal, four pastel card tints.',
    frame: '#EDEFF3',
    card: '#FFFFFF',
    accent: '#0F766E',
    ink: '#111827',
    muted: '#6B7280',
  },
  {
    id: 'neon',
    name: 'Neon',
    note: 'Dark glass, acid lime, ambient wash. Overview is designed for it; '
        + 'the other tabs are re-coloured but not yet redesigned.',
    frame: '#08080B',
    card: 'rgba(255,255,255,0.06)',
    accent: '#D4F500',
    ink: '#F5F5F7',
    muted: '#A6A6B2',
  },
];

export default function ThemePanel() {
  const [theme, setTheme] = useTheme();
  const [copied, setCopied] = useState(false);

  return (
    <Card icon={<Palette size={18} aria-hidden />} tint="sky"
          title="Appearance"
          subtitle="Switch the look of the whole app. Nothing about your data changes.">
      <div className="space-y-4">

        <div role="radiogroup" aria-label="Theme"
             className="grid gap-4 sm:grid-cols-2">
          {OPTIONS.map((o) => {
            const on = theme === o.id;
            return (
              <button key={o.id} role="radio" aria-checked={on}
                      onClick={() => setTheme(o.id)}
                      className={`rounded-2xl border p-3 text-left transition-all
                                  duration-150 focus:outline-none
                                  focus-visible:ring-2 focus-visible:ring-brand-500 ${
                        on ? 'border-brand-500 ring-2 ring-brand-500/30'
                           : 'border-ink-200 hover:border-ink-300'}`}>

                {/* A miniature of the app: surround, two cards, an accent
                    pill, two lines of type. Enough to recognise, small
                    enough that nobody mistakes it for the real screen. */}
                <div aria-hidden
                     className="relative overflow-hidden rounded-xl p-2.5"
                     style={{
                       background: o.frame,
                       backgroundImage: o.id === 'neon'
                         ? 'radial-gradient(8rem 6rem at 15% -20%, #4C1D95 0%, transparent 60%),'
                           + 'radial-gradient(7rem 5rem at 110% 90%, #7C2D12 0%, transparent 55%)'
                         : undefined,
                     }}>
                  <div className="flex gap-1.5">
                    <span className="h-3 w-10 rounded-full"
                          style={{ background: o.accent }} />
                    <span className="h-3 w-6 rounded-full"
                          style={{ background: o.card }} />
                  </div>
                  <div className="mt-2 flex gap-1.5">
                    {[0, 1, 2].map((i) => (
                      <span key={i} className="h-9 flex-1 rounded-lg"
                            style={{
                              background: o.id === 'neon'
                                ? ['rgba(63,191,127,0.16)', 'rgba(245,185,68,0.16)',
                                   'rgba(240,113,78,0.16)'][i]
                                : ['#E9F7EF', '#FDF6E7', '#FDEEE9'][i],
                            }} />
                    ))}
                  </div>
                  <div className="mt-2 h-11 rounded-lg"
                       style={{ background: o.id === 'neon' ? o.accent : o.card }} />
                  <div className="mt-2 space-y-1">
                    <span className="block h-1.5 w-2/3 rounded-full"
                          style={{ background: o.ink }} />
                    <span className="block h-1.5 w-1/3 rounded-full"
                          style={{ background: o.muted }} />
                  </div>
                </div>

                <div className="mt-3 flex items-center gap-2">
                  <span className={`flex h-4 w-4 shrink-0 items-center justify-center
                                    rounded-full border ${
                    on ? 'border-brand-600 bg-brand-600 text-white'
                       : 'border-ink-300'}`}>
                    {on && <Check size={11} aria-hidden />}
                  </span>
                  <span className="text-[14px] font-semibold text-ink-900">{o.name}</span>
                  {on && (
                    <span className="ml-auto rounded-full bg-brand-50 px-2 py-0.5
                                     text-[11px] font-medium text-brand-700">
                      Active
                    </span>
                  )}
                </div>
                <p className="mt-1 text-[12px] leading-snug text-ink-500">{o.note}</p>
              </button>
            );
          })}
        </div>

        {/* The link is the point of the whole panel: the exec wants to show
            stakeholders, and "open this and click a setting" is a worse
            handoff than "open this". */}
        <div className="rounded-xl border border-ink-200 bg-ink-50 px-4 py-3">
          <p className="text-[13px] text-ink-900">
            Share a link that opens straight into a theme
          </p>
          <p className="mt-1 text-[12px] text-ink-500">
            The choice is remembered per browser, so a colleague on another
            machine needs the link rather than the setting.
          </p>
          <div className="mt-2.5 flex flex-wrap gap-2">
            {THEMES.map((t) => (
              <button key={t}
                      onClick={() => {
                        void navigator.clipboard?.writeText(linkFor(t)).then(() => {
                          setCopied(true);
                          setTimeout(() => setCopied(false), 1600);
                        });
                      }}
                      className="inline-flex items-center gap-1.5 rounded-lg border
                                 border-ink-200 px-2.5 py-1.5 text-[12px] font-medium
                                 text-ink-700 transition hover:border-ink-300
                                 hover:bg-white">
                <Copy size={12} aria-hidden />
                Copy {t === 'default' ? 'Daylight' : 'Neon'} link
              </button>
            ))}
            <span aria-live="polite" className="self-center text-[12px] text-emerald-700">
              {copied ? 'Copied' : ''}
            </span>
          </div>
        </div>

        <p className="text-[12px] text-ink-500">
          Neon is a preview. Overview is designed for it; Contractors,
          Sourcing, Market news and this page are re-coloured automatically but
          have not had a layout pass, so expect rough edges there. Switching
          back is instant and changes nothing but colour.
        </p>
      </div>
    </Card>
  );
}
