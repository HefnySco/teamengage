// The SSE listener registry, moved out of app.js so kit modules (folders,
// glossary) can subscribe without importing app.js. app.js owns the
// socket itself and fans each message out through emitEvent.
const listeners = new Set();
export const onEvent = (fn) => (listeners.add(fn), () => listeners.delete(fn));
export const emitEvent = (e) => listeners.forEach((f) => f(e));
