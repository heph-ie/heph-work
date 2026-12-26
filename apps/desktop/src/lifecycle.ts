import type { DaemonLauncher } from "./daemon-launcher.js"

/**
 * Window/app lifecycle policy (Red Line #5, design §4.1): the Electron
 * window is disposable. Closing the last window — on ANY platform —
 * must never stop the daemon-hosted turns, PTYs or CLI processes.
 * Only the explicit "Quit & Stop Daemon" user action tears the daemon
 * down.
 */

/**
 * `window-all-closed` handler: quits the app without touching the
 * detached daemon (it keeps running for the next launch).
 */
export function onWindowAllClosed(app: { quit(): void }): void {
  app.quit()
}

/**
 * Explicit user-triggered quit (application menu "Quit & Stop Daemon"):
 * the ONLY path that stops the daemon, then quits the shell.
 */
export async function quitAndStopDaemon(
  launcher: Pick<DaemonLauncher, "stopDaemon">,
  app: { quit(): void },
): Promise<void> {
  await launcher.stopDaemon()
  app.quit()
}
