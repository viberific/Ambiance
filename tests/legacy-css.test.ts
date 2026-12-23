import { describe, expect, it } from 'vitest';

import { flattenLayers } from '../tools/legacy-css.mjs';

describe('flattenLayers (H9)', () => {
  it('unwraps layer blocks and keeps their order', () => {
    const css =
      '@layer theme,base,utilities;@layer theme{:root{--a:1}}@layer utilities{.p{padding:0}}.x{color:red}';
    expect(flattenLayers(css)).toBe(':root{--a:1}.p{padding:0}.x{color:red}');
  });

  it('keeps nested at-rules inside a layer intact', () => {
    const css =
      '@layer utilities{@supports (color:lab(0% 0 0)){.a{color:lab(1% 0 0)}}.b{margin:0}}';
    expect(flattenLayers(css)).toBe(
      '@supports (color:lab(0% 0 0)){.a{color:lab(1% 0 0)}}.b{margin:0}',
    );
  });

  it('does not treat braces or @layer inside strings as structure', () => {
    const css = '@layer base{.q::before{content:"@layer x{"}}';
    expect(flattenLayers(css)).toBe('.q::before{content:"@layer x{"}');
  });
});
