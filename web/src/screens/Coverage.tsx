/**
 * REMOVED — the Coverage tab is gone.
 *
 * Adding a market and searching it were two pages for one decision, and the
 * boundary between them was invisible: adding coverage is free, searching
 * costs money, and nothing on screen said so. People added coverage and
 * expected contractors to appear.
 *
 * Where everything went:
 *
 *   Add a market / add a state  ->  src/screens/NewSearch.tsx
 *                                   (typing a location now creates coverage
 *                                    for it as part of starting the search)
 *   Country selector            ->  src/screens/Settings.tsx
 *   Data protection             ->  src/screens/Settings.tsx
 *   Town browser, pause/resume  ->  src/components/TownBrowser.tsx,
 *                                   rendered by Settings
 *
 * Left as a signpost rather than deleted, because "where did Coverage go" is
 * a question someone will ask.
 */
export {};
