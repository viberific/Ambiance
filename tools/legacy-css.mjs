/**
 * H9: the TV build targets Chromium 87 (Android 10/11-era TV WebViews), but
 * Tailwind v4 wraps every rule in `@layer` and colours them with oklch() and
 * color-mix(). Chromium before 99 ignores an `@layer` block entirely, so on
 * those TVs every utility class disappeared and the UI lost all its styling.
 *
 * This runs on the finished CSS only:
 *   1. Lightning CSS lowers modern colour syntax for Chromium 87 (oklch() and
 *      static color-mix() become rgb(), with the modern form kept behind
 *      @supports where Lightning CSS can't resolve it statically).
 *   2. Every `@layer name { ... }` block is unwrapped in place and every
 *      `@layer a, b;` statement is removed. Tailwind emits its layers in
 *      cascade order (properties, theme, base, components, utilities), so
 *      source order after unwrapping gives the same winner as the layers did.
 *      Anything written outside a layer in src/index.css must therefore live
 *      in `@layer base` (or later) if Tailwind utilities are meant to beat it.
 */
import { transform } from 'lightningcss';
import { Buffer } from 'node:buffer';

/** Unwraps @layer blocks and drops @layer statements. Quote-aware. */
export function flattenLayers(css) {
  let out = '';
  let i = 0;
  /** Depth of each open block, and whether its closing brace must be dropped. */
  const stack = [];
  while (i < css.length) {
    const ch = css[i];
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < css.length && css[j] !== ch) j += css[j] === '\\' ? 2 : 1;
      out += css.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      i = end === -1 ? css.length : end + 2;
      continue;
    }
    if (ch === '@' && css.startsWith('@layer', i) && /[\s{;]/.test(css[i + 6] ?? '')) {
      let j = i + 6;
      while (j < css.length && css[j] !== '{' && css[j] !== ';') j += 1;
      if (css[j] === ';') {
        i = j + 1; // statement: `@layer a, b;`
      } else {
        stack.push(true); // block: drop the wrapper, keep its contents
        i = j + 1;
      }
      continue;
    }
    if (ch === '{') {
      stack.push(false);
    } else if (ch === '}') {
      const unwrap = stack.pop();
      i += 1;
      if (!unwrap) out += '}';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Vite plugin: rewrites every emitted .css asset for the TV's WebView. */
export function legacyCss({ chrome = 87 } = {}) {
  return {
    name: 'ambient-legacy-css',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      for (const asset of Object.values(bundle)) {
        if (asset.type !== 'asset' || !asset.fileName.endsWith('.css')) continue;
        const source =
          typeof asset.source === 'string' ? asset.source : Buffer.from(asset.source).toString();
        const lowered = transform({
          filename: asset.fileName,
          code: Buffer.from(source),
          minify: true,
          targets: { chrome: chrome << 16 },
        }).code.toString();
        asset.source = flattenLayers(lowered);
      }
    },
  };
}
