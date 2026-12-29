---
"@enbox/dwn-sdk-js": patch
"@enbox/agent": patch
---

Preserve canonical `DwnError` class identity across browser bundles so store-originated errors satisfy `instanceof DwnError` in handlers and retry loops:

- `@enbox/dwn-sdk-js`: bundle `level` for browsers into `dist/browser-level.mjs` (aliasing Node `events` to `eventemitter3`) and route `LevelWrapper`'s `Level` import through a `#level` package subpath import (`types`, `react-native`, `browser`, `default`) so `@enbox/dwn-sdk-js/stores/level` stays a regular SDK module sharing the single `DwnError` class while preserving React Native / Metro `'level'` resolution overrides.
- `@enbox/agent`: externalize `@enbox/dwn-sdk-js/stores/level` in `dist/browser.mjs` so `@enbox/agent` no longer inlines a duplicate copy of Level stores and `DwnError`.
