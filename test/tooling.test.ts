import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { bumpKind, changelogEntry, insertEntry, lintMessage, nextVersion, releaseNotes } from '../scripts/lib/conventional.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readPin } from '../tools/sync-contract.ts';
import { FILES, ICONS, MARKS, designDifferences, readDesignPin } from '../tools/sync-design.ts';

test('Conventional Commits titles', () => {
  assert.deepEqual(lintMessage('feat(api): add the change list'), []);
  assert.deepEqual(lintMessage('fix: reject an empty name (#12)'), []);
  assert.match(lintMessage('Add stuff')[0] ?? '', /not "<type>/);
  assert.match(lintMessage('feat: end with a period.').join(), /period/);
  assert.match(lintMessage('feat(API): x').join(), /lowercase/);
  assert.match(lintMessage(`feat: ${'x'.repeat(73)}`).join(), /max 72/);
});

test('version bumps in 0.y.z and after 1.0.0', () => {
  assert.equal(bumpKind(['docs: x', 'fix: y']), 'patch');
  assert.equal(bumpKind(['feat: x', 'fix: y']), 'minor');
  assert.equal(bumpKind(['fix!: x']), 'major');
  assert.equal(bumpKind(['chore: x']), null);
  assert.equal(nextVersion('0.1.0', 'major'), '0.2.0');
  assert.equal(nextVersion('0.1.0', 'minor'), '0.1.1');
  assert.equal(nextVersion('1.2.3', 'minor'), '1.3.0');
});

test('changelog entry and release notes', () => {
  const entry = changelogEntry('0.2.0', '2026-11-23', ['feat(api): add x', 'fix: y', 'docs: z']);
  const changelog = insertEntry(readFileSync('CHANGELOG.md', 'utf8'), entry);
  assert.match(releaseNotes(changelog, '0.2.0') ?? '', /### Added\n\n- \*\*api:\*\* add x\n\n### Fixed\n\n- y/);
  assert.ok(releaseNotes(changelog, '0.1.0'));
});

test('the contract pin names di-contract and a version', () => {
  assert.deepEqual(readPin(), { repo: 'dbqm45/di-contract', version: '0.38.0' });
  const { version } = JSON.parse(readFileSync('contract/contract.json', 'utf8')) as { version: string };
  assert.equal(version, readPin().version);
});

test('the design pin names di-contract and a full commit; src/admin/design/ is checked file by file', () => {
  const pin = readDesignPin();
  assert.equal(pin.repo, 'dbqm45/di-contract');
  assert.match(pin.commit, /^[0-9a-f]{40}$/);
  const dir = mkdtempSync(join(tmpdir(), 'design-pin-'));
  const write = (value: unknown) => {
    writeFileSync(join(dir, 'pin.json'), JSON.stringify(value));
    return () => readDesignPin(join(dir, 'pin.json'));
  };
  assert.throws(write({ repo: 'dbqm45/di-contract', commit: 'main' }), /40-character/);
  assert.throws(write({ repo: 'dbqm45/di-contract', commit: pin.commit, version: '1' }), /exactly two keys/);
  // The tokens, the shared classes, the font with its licence, every mark and every icon: nothing else.
  assert.deepEqual(FILES.filter((f) => !f.includes('/')), ['tokens.css', 'components.css']);
  assert.deepEqual(readdirSync('src/admin/design/fonts').sort(), ['OFL.txt', 'inter-latin-ext.woff2', 'inter-latin.woff2']);
  assert.deepEqual(readdirSync('src/admin/design/marks').sort(), MARKS.map((m) => `${m}.svg`).sort());
  assert.deepEqual(readdirSync('src/admin/design/icons').sort(), ICONS.map((i) => `${i}.svg`).sort());
  const source = mkdtempSync(join(tmpdir(), 'design-src-'));
  const target = mkdtempSync(join(tmpdir(), 'design-copy-'));
  cpSync('src/admin/design', source, { recursive: true });
  cpSync('src/admin/design', target, { recursive: true });
  assert.deepEqual(designDifferences(source), []);
  assert.deepEqual(designDifferences(source, target), []);
  writeFileSync(join(source, 'tokens.css'), ':root{}');
  assert.deepEqual(designDifferences(source), ['differs: src/admin/design/tokens.css']);
  rmSync(join(source, 'marks', 'di-release.svg'));
  rmSync(join(target, 'icons', 'ok.svg'));
  writeFileSync(join(target, 'extra.css'), '');
  assert.deepEqual(designDifferences(source, target), [
    'differs: src/admin/design/tokens.css', 'not in design/: marks/di-release.svg', 'missing: src/admin/design/icons/ok.svg', 'not pinned: src/admin/design/extra.css',
  ]);
});
