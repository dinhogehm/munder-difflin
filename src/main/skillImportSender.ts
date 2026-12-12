/**
 * Which IPC senders may drive the skill importer. Pure (no Electron import) so
 * it can be unit-tested: index.ts gathers the facts from Electron and asks.
 */
import { fileURLToPath } from 'node:url';

export interface SenderFacts {
  /** The window owning the sender exists and is not destroyed. */
  windowAlive: boolean;
  /** The event came from the top-level frame of the sender's WebContents (not an iframe). */
  isMainFrame: boolean;
  /** URL of the frame that sent the message, null when unknown. */
  frameUrl: string | null;
  /** WebContents id of the sender. */
  webContentsId: number;
  /** The dev-server URL the renderer is loaded from, or null when it is loaded from a file (packaged build). */
  rendererUrl: string | null;
  /** Absolute path of the renderer's index.html in a packaged build (what the window was loaded
   *  from). The only file: page trusted when there is no dev server; null trusts no file at all. */
  rendererFilePath: string | null;
}

/** True when `url` is exactly the app's own renderer file (query and hash aside). */
function isRendererFile(url: URL, expected: string | null): boolean {
  if (!expected || url.protocol !== 'file:' || url.host !== '') return false;
  let actual: string;
  try { actual = fileURLToPath(url); } catch {
    // An install path with a literal `%` (".../100%/App.app") reaches us unescaped, which is not
    // valid percent-encoding. Read each `%` that does not start an escape as itself and retry.
    try { actual = fileURLToPath(`file://${url.pathname.replace(/%(?![0-9a-f]{2})/gi, '%25')}`); } catch { return false; }
  }
  if (actual === expected) return true;
  // Windows paths are case-insensitive and the drive letter's case varies.
  return /^[a-z]:\\/i.test(expected) && actual.toLowerCase() === expected.toLowerCase();
}

/** The sender's WebContents id when it is one of our own windows' top-level frame, else null. */
export function trustedSkillImportSender(f: SenderFacts): number | null {
  if (!f.windowAlive || !f.isMainFrame || f.frameUrl === null) return null;
  try {
    const url = new URL(f.frameUrl);
    const ours = f.rendererUrl ? url.origin === new URL(f.rendererUrl).origin : isRendererFile(url, f.rendererFilePath);
    return ours ? f.webContentsId : null;
  } catch { return null; }
}
