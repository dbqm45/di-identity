import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { bumpKind, changelogEntry, insertEntry, lintMessage, nextVersion, releaseNotes } from '../scripts/lib/conventional.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readPin } from '../tools/sync-contract.ts';
import { FILES, designDifferences, readDesignPin } from '../tools/sync-design.ts';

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
  assert.deepEqual(readPin(), { repo: 'dbqm45/di-contract', version: '0.37.0' });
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
  const source = mkdtempSync(join(tmpdir(), 'design-src-'));
  for (const f of FILES) writeFileSync(join(source, f), readFileSync(join('src/admin/design', f)));
  assert.deepEqual(designDifferences(source), []);
  writeFileSync(join(source, 'tokens.css'), ':root{}');
  assert.deepEqual(designDifferences(source), ['differs: src/admin/design/tokens.css']);
});
