/**
 * Asks the user to confirm a destructive action.
 *
 * In the desktop app `tauri-plugin-dialog` replaces `window.confirm` with an async
 * native dialog that resolves to the answer, so the result MUST be awaited: a
 * synchronous caller would read the pending Promise as consent. Plain DOM
 * environments (unit tests) still return a boolean.
 */
export async function confirmAction(message: string): Promise<boolean> {
  const answer: boolean | Promise<boolean> = window.confirm(message);
  return (await answer) === true;
}
