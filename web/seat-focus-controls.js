// The floor seat's focus actions: set, lock/unlock and clear as one row of
// bare glyph buttons. Kept out of app.js so the mount tests can render the
// controls without starting the whole board.
import { html } from "./kit/html.js";
import { BrainIcon, LockIcon, UnlockIcon, XIcon } from "./kit/icons.js";

export const SeatFocusControls = ({ focus, onSet, onLock, onClear }) => {
  const LockGlyph = focus?.locked ? LockIcon : UnlockIcon;
  const lockTitle = focus?.locked
    ? "let the agent change its focus again"
    : "lock the focus — the agent cannot change it";
  return html`<span class="of-focusbtns">
    <button type="button" class="of-focusbtn of-focusset" title="set this session's focus — workspace[/app,app]" aria-label="set this session's focus — workspace[/app,app]" onClick=${onSet}><${BrainIcon} size=${14} /></button>
    ${focus && html`<button type="button" class="of-focusbtn of-focuslock" title=${lockTitle} aria-label=${lockTitle} onClick=${onLock}><${LockGlyph} /></button>`}
    ${focus && html`<button type="button" class="of-focusbtn of-focusclear" title="remove the focus" aria-label="remove the focus" onClick=${onClear}><${XIcon} /></button>`}
  </span>`;
};
