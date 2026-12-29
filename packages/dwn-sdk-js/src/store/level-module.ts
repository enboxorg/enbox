// Re-exports `Level` from `'level'` for two targets:
// - Browsers: bundled into `dist/browser-level.mjs` (aliasing Node `events` to `eventemitter3`).
// - React Native: compiled to `dist/esm/src/store/level-module.js` as the `#level` subpath target,
//   because Metro does not support bare package-name targets in `package.json` `"imports"`, while
//   resolving through a relative file lets React Native apps' `'level'` resolver override work.
export { Level } from 'level';
