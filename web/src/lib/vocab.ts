/**
 * Plain-English vocabulary, in one file.
 *
 * The brief asked for wording a five-year-old could follow. The risk with that
 * instruction is a screen that is friendly and *wrong* — "quality level" is
 * clearer than "threshold" right up until someone believes it means the
 * contractor's quality rather than our confidence in the record.
 *
 * So the rule applied throughout: simplify the LABEL, keep the meaning exact,
 * and put the precise version in the tooltip. Nobody is protected by jargon,
 * and nobody is served by a cheerful lie.
 *
 * Everything user-facing lives here so the words can be reviewed as a set
 * rather than found scattered across nine components.
 */

/**
 * The seven statuses the database allows, in pipeline order. See migration 028.
 *
 * Order is load-bearing: it is what the board's columns are drawn from, and it
 * must match `pipeline_stage()` in SQL. Two definitions of an order is one
 * definition too many, so if you add a stage, change both in the same commit.
 *
 * `declined` sits last because it is an exit, not an advanced stage.
 */
export const STATUSES = [
  {
    id: 'not_contacted',
    label: 'Not contacted',
    short: 'New',
    tone: 'grey',
    help: 'You have not written to this contractor yet.',
  },
  {
    id: 'emailed',
    label: 'Emailed',
    short: 'Emailed',
    tone: 'green',
    help: 'You have sent them an email and are waiting to hear back.',
  },
  {
    id: 'replied',
    label: 'Replied',
    short: 'Replied',
    tone: 'blue',
    help: 'They wrote back. Worth reading before you email anyone else.',
  },
  {
    id: 'meeting',
    label: 'Meeting booked',
    short: 'Meeting',
    tone: 'amber',
    help: 'A call or a site visit is arranged.',
  },
  {
    id: 'bid_received',
    label: 'Quote received',
    short: 'Quoted',
    tone: 'violet',
    help: 'They have given you a price.',
  },
  {
    id: 'hired',
    label: 'Hired',
    short: 'Hired',
    tone: 'green-dark',
    help: 'You gave them the work. The end of the line, and the point of all this.',
  },
  {
    id: 'declined',
    label: 'Not interested',
    short: 'Declined',
    tone: 'red',
    help: 'They turned the work down, or you ruled them out.',
  },
] as const;

export type StatusId = (typeof STATUSES)[number]['id'];

export const statusOf = (id: string | null | undefined) =>
  STATUSES.find((s) => s.id === id) ?? STATUSES[0];

/**
 * The swatch for a stage, in one place.
 *
 * This map existed three times — in Board, in the status pill on the
 * contractor table, and about to be written a fourth time for the pipeline
 * strip on Overview. Three copies of a colour table is three chances for the
 * board and the dashboard to disagree about what "Replied" looks like, which
 * is exactly the kind of drift that makes an interface feel assembled rather
 * than designed.
 *
 * Written out rather than composed, because Tailwind v4 only ships classes it
 * can literally see in the source — a class built at runtime produces nothing.
 */
export const STATUS_DOT: Record<string, string> = {
  // `grey` is "not contacted", which early on is almost everybody. At ink-400
  // a full-width slab of it reads as a disabled progress bar; ink-300 reads as
  // "not yet", which is what it means.
  grey: 'bg-ink-300', green: 'bg-emerald-500', blue: 'bg-blue-500',
  amber: 'bg-amber-500', violet: 'bg-violet-500',
  'green-dark': 'bg-emerald-600', red: 'bg-red-500',
};

/** The same seven, as a soft surface. For anything stage-coloured that is a
 *  panel rather than a dot. */
export const STATUS_SOFT: Record<string, string> = {
  grey: 'bg-ink-100', green: 'bg-emerald-50', blue: 'bg-blue-50',
  amber: 'bg-amber-50', violet: 'bg-violet-50',
  'green-dark': 'bg-emerald-100', red: 'bg-red-50',
};

/**
 * Trade colours.
 *
 * Keyed on `trade_key`, never on the label — the label is localised, so a
 * colour keyed on it would change when someone switches country. That is the
 * same bug that made the trade selection empty itself in the search form.
 *
 * Colours are assigned by what the trade DOES, so the grouping is learnable:
 * water is blue, heat is orange, structure is stone, outdoors is green,
 * electrical is amber, cleaning is teal.
 */
const TRADE_COLOUR: Record<string, string> = {
  plumber: 'blue', drain_cleaning: 'blue', water_heater: 'blue',
  well_water_treatment: 'blue', septic_service: 'blue',

  hvac: 'orange', furnace_repair: 'orange', air_duct_cleaning: 'orange',
  chimney_sweep: 'orange',

  electrician: 'amber', generator: 'amber',

  roofer: 'red', gutter: 'red', siding: 'red', foundation: 'red',
  window_replacement: 'red', garage_door: 'red',

  landscaping: 'green', tree_service: 'green', fencing: 'green',
  pool_service: 'green', pest_control: 'green', snow_removal: 'green',

  house_cleaning: 'teal', carpet_cleaning: 'teal', mold_remediation: 'teal',
  junk_removal: 'teal',

  painter: 'violet', flooring: 'violet', handyman: 'violet',
  general_contractor: 'violet', appliance_repair: 'violet', locksmith: 'violet',
};

/** Tailwind classes per colour name. Written out because Tailwind v4 only
 *  ships classes it can see in the source — a template string would produce
 *  nothing at all. */
export const TRADE_CLASS: Record<string, string> = {
  blue:   'bg-blue-50 text-blue-700 border-blue-200',
  orange: 'bg-orange-50 text-orange-700 border-orange-200',
  amber:  'bg-amber-50 text-amber-800 border-amber-200',
  red:    'bg-red-50 text-red-700 border-red-200',
  green:  'bg-emerald-50 text-emerald-700 border-emerald-200',
  teal:   'bg-teal-50 text-teal-700 border-teal-200',
  violet: 'bg-violet-50 text-violet-700 border-violet-200',
  grey:   'bg-ink-100 text-ink-700 border-ink-200',
};

export const tradeColour = (key: string | null | undefined) =>
  (key && TRADE_COLOUR[key]) || 'grey';

/**
 * Email confidence, as three dots rather than a word.
 *
 * "HIGH" is a label from the crawler. What a person needs to know is whether
 * to trust the address enough to send to it, which is what these say.
 */
export const CONFIDENCE = {
  HIGH:   { dots: 3, help: 'We are very sure this address is right — it was published on the company’s own website.' },
  MEDIUM: { dots: 2, help: 'Fairly sure. Found on their site, but somewhere less definite than a contact page.' },
  LOW:    { dots: 1, help: 'Least sure of the three. Worth a look before you send anything important.' },
} as const;
