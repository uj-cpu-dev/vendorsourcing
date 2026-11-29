/**
 * REMOVED — the Searches tab is gone.
 *
 * A search turned out not to be something anyone wants to look at for its own
 * sake; it is a way of slicing the contractor list. So:
 *
 *   - live progress moved to  src/components/JobProgress.tsx  and now renders
 *     above the contractor table, where the results actually land;
 *   - "which contractors did that search find?" became a filter, backed by
 *     src/components/SearchPicker.tsx and vendors.first_seen_job_id.
 *
 * This file is left as a signpost rather than deleted, because "where did the
 * Searches screen go" is a question someone will ask.
 */
export {};
