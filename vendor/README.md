# Vendored packages

## cheerio-select (2.1.0, MIT, patched)

The newest cheerio (1.2.0) still depends on `domutils` 3 and `parse5` 7, which have known security issues:
- `domutils` < 4.1.0: CVE-2026-145164, CVE-2026-145165, CVE-2026-145167 and CVE-2026-145168;
- `parse5` < 8.1.1: CVE-2026-133245.

`package.json` overrides move cheerio to the fixed versions: `domutils` 4, `domhandler` 6, `htmlparser2` 12,
`parse5` 8 and `dom-serializer` 3. cheerio itself works with them; only its selector engine, cheerio-select, does not:
- it uses `css-select` 5, which needs domutils 3;
- it calls `css-select`'s old `_compileToken`.

This copy of cheerio-select 2.1.0 is changed in four ways (both `lib/index.js` and `lib/esm/index.js`):
- it uses `css-select` 7;
- `_compileToken` becomes `_compileUnsafe`, which has the same arguments;
- the adapter gets `isTag` from `domhandler`, since domutils 4 dropped it;
- it no longer re-exports `filters`/`pseudos`/`aliases`, which css-select 7 no longer exports and cheerio does not use.

Remove this folder, the `cheerio-select` dependency and the parser overrides in `package.json` once a cheerio release
depends on `domutils` >= 4.1 and `parse5` >= 8.1.1.
