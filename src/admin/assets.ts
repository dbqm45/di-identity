import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

/**
 * The console's stylesheet and fonts (docs/plan-admin-console-wyglad.md, decisions 1–3): the suite's tokens pinned in
 * src/admin/design/tokens.css, then src/admin/assets/console.css, served as one file whose name carries a hash of its
 * content, so it may be cached for good; Inter is served from here too (no outside address in the CSP).
 */
export interface Asset {
  type: string;
  body: Buffer;
}

const read = (path: string) => readFileSync(new URL(path, import.meta.url));

export function consoleAssets(): { stylesheet: string; assets: Map<string, Asset> } {
  const css = Buffer.concat([read('./design/tokens.css'), Buffer.from('\n'), read('./assets/console.css')]);
  const stylesheet = `console-${createHash('sha256').update(css).digest('hex').slice(0, 12)}.css`;
  const assets = new Map<string, Asset>([
    [stylesheet, { type: 'text/css; charset=utf-8', body: css }],
    ['inter-latin.woff2', { type: 'font/woff2', body: read('./assets/fonts/inter-latin.woff2') }],
    ['inter-latin-ext.woff2', { type: 'font/woff2', body: read('./assets/fonts/inter-latin-ext.woff2') }],
  ]);
  return { stylesheet: `/admin/assets/${stylesheet}`, assets };
}

/** Read once at start: the files ship with the image and do not change while it runs. */
export const CONSOLE_ASSETS = consoleAssets();
export const STYLESHEET = CONSOLE_ASSETS.stylesheet;
