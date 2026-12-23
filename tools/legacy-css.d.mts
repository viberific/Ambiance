import type { Plugin } from 'vite';

export function flattenLayers(css: string): string;
export function legacyCss(options?: { chrome?: number }): Plugin;
