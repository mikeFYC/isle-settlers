// Embedded single-player build (`pnpm build:embed`): for hosting the game as
// static files inside a sandboxed page, e.g. a claude.ai artifact. There is
// no game server, file downloads are blocked and WebGPU may be unavailable,
// so online play and replay downloads are hidden and WebGL2 is used.
export const EMBEDDED = import.meta.env.VITE_EMBED === '1';

// Public static web demo (`pnpm build:pages`, e.g. GitHub Pages): no backend
// multiplayer server, so `/api` tabs/requests are hidden, while full WebGPU,
// 3D GLB assets, PWA offline install, and replay/SVG/STL downloads stay enabled.
export const STATIC_DEMO = import.meta.env.VITE_STATIC_DEMO === '1';

// True whenever there is no `/api` game server alongside the static frontend.
export const NO_SERVER = EMBEDDED || STATIC_DEMO;
