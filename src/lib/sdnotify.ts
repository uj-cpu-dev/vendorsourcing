import { execFile } from 'node:child_process';

/**
 * systemd's notification protocol, in about twenty lines.
 *
 * WHY THIS EXISTS
 *
 * The unit already had `Restart=always`, so a worker that CRASHES comes back
 * within ten seconds. On 30 Aug it went quiet for fifteen minutes and had to
 * be restarted by hand — because it had not crashed. The process was alive and
 * not working: hung on a socket read, most likely, which is the ordinary way a
 * network-bound daemon dies without dying.
 *
 * systemd cannot see that. It watches for a process that exits. A process that
 * sits there doing nothing looks identical to one working hard.
 *
 * The watchdog inverts the test: instead of systemd noticing death, the worker
 * has to keep proving life. Stop proving it — for any reason, crash or hang or
 * deadlock or a `for` loop with no exit — and systemd kills and restarts it.
 *
 * No dependency. sd_notify is a datagram of `KEY=value` lines sent to the unix
 * socket named in $NOTIFY_SOCKET. That is the entire protocol.
 */

const socketPath = process.env.NOTIFY_SOCKET;

/**
 * True when running under systemd with `Type=notify`.
 *
 * Everything here is a no-op otherwise, so the worker runs unchanged under
 * `npm run` locally, in a container, or under any other supervisor.
 */
export const underSystemd = Boolean(socketPath);

function send(message: string): void {
  if (!socketPath) return;
  execFile('/usr/bin/systemd-notify', [message], () => {});
}

/** Startup is finished. Required under Type=notify, or systemd concludes the
 *  service failed to start and kills it after TimeoutStartSec. */
export const ready = () => send('READY=1');

/** Still alive. Must arrive more often than WatchdogSec. */
export const alive = () => send('WATCHDOG=1');

/** Shutting down cleanly, so systemd does not count it as a failure. */
export const stopping = () => send('STOPPING=1');

/** One line of status, visible in `systemctl status`. Cheap and genuinely
 *  useful: it puts "crawling, backlog of 412 sites" next to the unit. */
export const status = (text: string) => send(`STATUS=${text}`);
