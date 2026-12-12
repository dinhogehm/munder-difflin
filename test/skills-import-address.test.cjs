'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');
const { parseSkillImportAddress, skillsShPageUrl } = loadTs('src/shared/skillImportAddress.ts');

const ok = (host, owner, repo, skill = null, ref = null, path = null) => ({ ok: true, target: { host, owner, repo, skill, ref, path } });

const ACCEPT = [
  ['https://skills.sh/anthropics/skills/frontend-design', ok('skills.sh', 'anthropics', 'skills', 'frontend-design')],
  ['https://www.skills.sh/anthropics/skills/pdf/', ok('skills.sh', 'anthropics', 'skills', 'pdf')],
  ['skills.sh/vercel-labs/agent-skills/react-best-practices', ok('skills.sh', 'vercel-labs', 'agent-skills', 'react-best-practices')],
  ['https://skills.sh/anthropics/skills', ok('skills.sh', 'anthropics', 'skills')],
  ['https://github.com/anthropics/skills', ok('github.com', 'anthropics', 'skills')],
  ['https://github.com/anthropics/skills.git', ok('github.com', 'anthropics', 'skills')],
  ['https://github.com/anthropics/skills/tree/main/skills/pdf', ok('github.com', 'anthropics', 'skills', null, 'main', 'skills/pdf')],
  ['https://github.com/anthropics/skills/tree/v1.2.3', ok('github.com', 'anthropics', 'skills', null, 'v1.2.3')],
  ['https://github.com/anthropics/skills/blob/main/skills/pdf/SKILL.md', ok('github.com', 'anthropics', 'skills', null, 'main', 'skills/pdf')],
  ['anthropics/skills', ok('github.com', 'anthropics', 'skills')],
  ['  anthropics/skills  ', ok('github.com', 'anthropics', 'skills')],
  ['anthropics/skills --skill pdf', ok('github.com', 'anthropics', 'skills', 'pdf')],
  ['anthropics/skills --skill=pdf', ok('github.com', 'anthropics', 'skills', 'pdf')],
  ['anthropics/skills#pdf', ok('github.com', 'anthropics', 'skills', 'pdf')],
  ['https://github.com/anthropics/skills --skill "pdf"', ok('github.com', 'anthropics', 'skills', 'pdf')],
  ['npx skills add https://github.com/anthropics/skills --skill pdf', ok('github.com', 'anthropics', 'skills', 'pdf')],
  ['npx skills@latest add anthropics/skills', ok('github.com', 'anthropics', 'skills')],
  ['https://skills.sh/anthropics/skills/pdf#pdf', ok('skills.sh', 'anthropics', 'skills', 'pdf')],
  ['HTTPS://GITHUB.COM/anthropics/skills', ok('github.com', 'anthropics', 'skills')]
];

for (const [input, expected] of ACCEPT) {
  test(`accepts ${JSON.stringify(input)}`, () => assert.deepEqual(parseSkillImportAddress(input), expected));
}

const REJECT = [
  ['', 'empty'],
  ['   ', 'empty'],
  ['http://github.com/anthropics/skills', 'scheme'],
  ['ftp://github.com/anthropics/skills', 'scheme'],
  ['file:///etc/passwd', 'scheme'],
  ['javascript:alert(1)', 'scheme'],
  ['https://evil.example/anthropics/skills', 'host_not_allowed'],
  ['https://github.com.evil.example/anthropics/skills', 'host_not_allowed'],
  ['https://raw.githubusercontent.com/anthropics/skills/main/x', 'host_not_allowed'],
  ['https://gist.github.com/anthropics/abc', 'host_not_allowed'],
  ['https://skills.sh.evil.io/a/b/c', 'host_not_allowed'],
  ['https://user:pw@github.com/anthropics/skills', 'credentials'],
  ['https://github.com:8443/anthropics/skills', 'port'],
  ['https://skills.sh/api/skills', 'bad_owner'],
  ['https://skills.sh/search/x', 'bad_owner'],
  ['https://skills.sh/a/b/c/d', 'unrecognized'],
  ['https://skills.sh/anthropics', 'unrecognized'],
  ['https://github.com/anthropics', 'unrecognized'],
  ['https://github.com/anthropics/skills/issues/3', 'unrecognized'],
  ['https://github.com/anthropics/skills/tree', 'unrecognized'],
  ['https://github.com/anthropics/skills/blob/main/README.md', 'unrecognized'],
  ['https://github.com/-bad/skills', 'bad_owner'],
  ['https://github.com/anthropics/a..b', 'bad_repo'],
  ['https://github.com/anthropics/sk%20ills', 'bad_repo'],
  ['https://github.com/anthropics/skills/tree/main/../../etc', 'unrecognized'],
  ['https://github.com/anthropics/skills/tree/main/a%2F..%2Fb', 'unrecognized'],
  ['https://github.com/anthropics/skills/tree/main/a%2fb', 'unrecognized'],
  ['https://github.com/anthropics/skills/tree/ma..in', 'bad_ref'],
  ['https://github.com/anthropics/skills//tree/main', 'unrecognized'],
  ['anthropics/skills/extra', 'unrecognized'],
  ['a b', 'unrecognized'],
  ['anthropics/skills --skill ../x', 'bad_skill'],
  ['anthropics/skills --skill a/b', 'bad_skill'],
  ['anthropics/skills#docx --skill pdf', 'conflict'],
  ['anthropics/skills --yes', 'unrecognized'],
  ['anthropics/skills --skill pdf && rm -rf /', 'unrecognized'],
  ['https://skills.sh/anthropics/skills/pdf --skill docx', 'conflict'],
  ['anthropics/sk\u202eills', 'bad_chars'],
  ['anthropics/skills\u0000', 'bad_chars'],
  ['C:\\Users\\x\\skills', 'scheme'],
  ['x'.repeat(3000), 'too_long']
];

for (const [input, reason] of REJECT) {
  test(`rejects ${JSON.stringify(input.slice(0, 60))} as ${reason}`, () => {
    const r = parseSkillImportAddress(input);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'invalid_address');
    assert.equal(r.reason, reason);
  });
}

test('packs are recognised and refused, not parsed', () => {
  for (const u of ['https://skills.sh/p/some-pack', 'https://skills.sh/p/a/b']) {
    const r = parseSkillImportAddress(u);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'pack_unsupported');
  }
});

test('non-string input is refused', () => {
  for (const v of [undefined, null, 5, {}, ['a/b']]) assert.equal(parseSkillImportAddress(v).ok, false);
});

test('the skills.sh page link is built only from valid parts', () => {
  assert.equal(skillsShPageUrl('anthropics', 'skills', 'pdf'), 'https://skills.sh/anthropics/skills/pdf');
  assert.equal(skillsShPageUrl('anthropics', 'skills', '../x'), null);
  assert.equal(skillsShPageUrl('a b', 'skills', 'pdf'), null);
});

test('page anchors on blob and skills.sh URLs are not skill names', () => {
  const { parseSkillImportAddress } = loadTs('src/shared/skillImportAddress.ts');
  const a = parseSkillImportAddress('https://github.com/acme/skills/blob/main/skills/x/SKILL.md#L10');
  assert.equal(a.ok, true);
  assert.equal(a.target.skill, null);
  const b = parseSkillImportAddress('https://skills.sh/acme/skills/pdf#section');
  assert.equal(b.ok, true);
  assert.equal(b.target.skill, 'pdf');
  const c = parseSkillImportAddress('acme/skills#pdf');
  assert.equal(c.target.skill, 'pdf');
});
