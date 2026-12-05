import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import type { PackViewSpec } from "./schema.js";
import type { Pack } from "./load.js";

/**
 * TE-0578 / PS4: pack screens — a view may name a JS module inside its
 * pack folder (`screen:`) plus the screen-kit major it needs (`kit:`).
 * Pack load checks both; the daemon serves the module read-only behind
 * the UI token and the web renders its default export with
 * `{ data, onOpen, reload, kit }`. Anything that fails falls back to the
 * generic tree, list or board.
 */

/**
 * The web kit major this build ships — the major half of
 * `KIT_VERSION` in web/kit/index.js. view-screen.test.ts pins the two
 * together so a kit bump cannot drift from the pack-load check.
 */
export const WEB_KIT_MAJOR = 1;

/**
 * Why a declared `screen:` path is not usable inside `packDir`, or
 * undefined when it is — absolute paths and `..` escapes refuse, and the
 * file must exist as a regular file at load time.
 */
export function screenPathProblem(packDir: string, screen: string): string | undefined {
  if (isAbsolute(screen)) {
    return `screen '${screen}' is absolute — it must name a file inside the pack folder`;
  }
  const root = resolve(packDir);
  const file = resolve(root, screen);
  if (file !== root && !file.startsWith(root + sep)) {
    return `screen '${screen}' escapes the pack folder`;
  }
  try {
    if (!statSync(file).isFile()) return `screen '${screen}' is not a file`;
    // Lexical containment is not enough: a symlink inside the pack can
    // point outside it. Compare real paths after the existence check so
    // the served module cannot escape the pack folder through one.
    const realRoot = realpathSync(root);
    const realFile = realpathSync(file);
    if (realFile !== realRoot && !realFile.startsWith(realRoot + sep)) {
      return `screen '${screen}' escapes the pack folder through a symlink`;
    }
  } catch {
    return `screen '${screen}' does not exist in the pack folder`;
  }
  return undefined;
}

/**
 * The absolute path a view's screen module resolves to — re-checked at
 * serve time so a file deleted after pack load answers undefined instead
 * of serving a stale path. Undefined when the view names no screen.
 */
export function packScreenFile(
  pack: Pack | undefined,
  view: PackViewSpec | undefined,
): string | undefined {
  if (pack?.dir === undefined || view?.screen === undefined) return undefined;
  return screenPathProblem(pack.dir, view.screen) === undefined
    ? resolve(pack.dir, view.screen)
    : undefined;
}
