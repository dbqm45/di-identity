import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';

/**
 * The console's stylesheet, fonts, marks and icons. src/admin/design/ is the pinned copy of the suite's look
 * (dbqm45/di-contract design/, tools/design-pin.json): its tokens.css and components.css (the shared dis-* classes),
 * then src/admin/assets/console.css (this console's own layout), are served as one file whose name carries a hash of
 * its content, so it may be cached for good. Inter, the application marks and the tools' logos are served from here
 * too (no outside address in the CSP); the shared icons are put inline by pages.ts.
 */
/** The tools with a logo in src/admin/assets/logos/ (simple-icons, CC0); any other tool gets the initials tile. */
export const TOOL_LOGOS = ['github', 'jira', 'confluence', 'figma', 'openapi', 'miro'] as const;

/** The address of a tool's logo, or null when it has none. */
export const logoOf = (tool: string): string | null => ((TOOL_LOGOS as readonly string[]).includes(tool) ? `/admin/assets/logo-${tool}.svg` : null);

export interface Asset {
  type: string;
  body: Buffer;
}

const read = (path: string) => readFileSync(new URL(path, import.meta.url));

/** The marks in the pinned design/marks/: the file name is the client id of an application, or `suite`. */
export const MARKS: readonly string[] = readdirSync(new URL('./design/marks/', import.meta.url))
  .filter((f) => f.endsWith('.svg'))
  .map((f) => f.slice(0, -'.svg'.length))
  .sort();

/** The address of an application's mark, or null when the design has none for it (the tile then shows initials). */
export const markOf = (clientId: string): string | null => (MARKS.includes(clientId) ? `/admin/assets/mark-${clientId}.svg` : null);

/** The icons of the shared classes (design/icons/): the five states of a pill, the shell's buttons, the AI label. */
export type SharedIcon = 'ok' | 'progress' | 'waiting' | 'problem' | 'neutral' | 'menu' | 'chevron' | 'grid' | 'spark';
const SHARED_ICONS: SharedIcon[] = ['ok', 'progress', 'waiting', 'problem', 'neutral', 'menu', 'chevron', 'grid', 'spark'];

/**
 * What stands inside the <svg> of each shared icon: pages.ts puts it inline, so the icon takes the colour of the text
 * around it. The files hold only path, circle and rect with geometry (checked in di-contract).
 */
export const ICON_SHAPES = Object.fromEntries(SHARED_ICONS.map((name) => {
  const text = read(`./design/icons/${name}.svg`).toString('utf8');
  return [name, text.slice(text.indexOf('>') + 1, text.lastIndexOf('</svg>'))];
})) as Record<SharedIcon, string>;

export function consoleAssets(): { stylesheet: string; assets: Map<string, Asset> } {
  const css = Buffer.concat([read('./design/tokens.css'), Buffer.from('\n'), read('./design/components.css'), Buffer.from('\n'), read('./assets/console.css')]);
  const stylesheet = `console-${createHash('sha256').update(css).digest('hex').slice(0, 12)}.css`;
  const assets = new Map<string, Asset>([
    [stylesheet, { type: 'text/css; charset=utf-8', body: css }],
    ['inter-latin.woff2', { type: 'font/woff2', body: read('./design/fonts/inter-latin.woff2') }],
    ['inter-latin-ext.woff2', { type: 'font/woff2', body: read('./design/fonts/inter-latin-ext.woff2') }],
    ...MARKS.map((id): [string, Asset] => [`mark-${id}.svg`, { type: 'image/svg+xml', body: read(`./design/marks/${id}.svg`) }]),
    ...TOOL_LOGOS.map((id): [string, Asset] => [`logo-${id}.svg`, { type: 'image/svg+xml', body: read(`./assets/logos/${id}.svg`) }]),
  ]);
  return { stylesheet: `/admin/assets/${stylesheet}`, assets };
}

/** Read once at start: the files ship with the image and do not change while it runs. */
export const CONSOLE_ASSETS = consoleAssets();
export const STYLESHEET = CONSOLE_ASSETS.stylesheet;
