/**
 * REPLACED by ./worker.tsx.
 *
 * This was one component that rendered either a small dot or a full-width
 * alert depending on state, and it was placed in the header. That meant the
 * header layout changed shape the moment the worker went down — the tabs
 * wrapped onto two lines and the sign-out link was pushed into a corner,
 * exactly when you most needed to read the message.
 *
 * It is now two components with two homes: WorkerDot in the header, which
 * never changes width by much, and WorkerAlert in the page body, which is
 * free to be as wide as it likes.
 */
export { WorkerDot, WorkerAlert, useWorker } from './worker';
