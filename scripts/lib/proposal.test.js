'use strict';

/**
 * Proposals end to end: an owner's app and a copy of it (made as studio clone makes one), both talking to a bare repo that
 * stands in for GitHub (git's url.<bare>.insteadOf maps https://github.com/owner/my-app.git to it), and a fake gh on the PATH
 * that keeps pull requests as files, logs every call and keeps refs/pull/<n>/head on the branch, as GitHub does.
 *
 * Run tests: node --test lib/proposal.test.js
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const feature = require('./feature');
const { close, copyInfo, githubRepo, list, retry, send, slug, tryIt } = require('./proposal');

const IDENTITY = { GIT_AUTHOR_NAME: 'Test User', GIT_AUTHOR_EMAIL: 'user@example.com', GIT_COMMITTER_NAME: 'Test User', GIT_COMMITTER_EMAIL: 'user@example.com' };
const GITHUB = 'https://github.com/owner/my-app.git';
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, ...IDENTITY } }).trim();

const FAKE_GH = `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
const args = process.argv.slice(2), dir = process.env.FAKE_GH_DIR, bare = process.env.FAKE_GH_BARE;
fs.appendFileSync(path.join(dir, 'log.jsonl'), JSON.stringify(args) + '\\n');
if (fs.existsSync(path.join(dir, 'down'))) { console.error('error connecting to api.github.com'); process.exit(1); }
const opt = (name) => args[args.indexOf(name) + 1];
const prFile = (n) => path.join(dir, 'prs', n + '.json');
const readPr = (n) => JSON.parse(fs.readFileSync(prFile(n), 'utf8'));
const writePr = (pr) => { fs.mkdirSync(path.join(dir, 'prs'), { recursive: true }); fs.writeFileSync(prFile(pr.number), JSON.stringify(pr)); };
const follow = (pr) => execFileSync('git', ['-C', bare, 'update-ref', 'refs/pull/' + pr.number + '/head', 'refs/heads/' + pr.headRefName]);
const all = () => (fs.existsSync(path.join(dir, 'prs')) ? fs.readdirSync(path.join(dir, 'prs')) : []).map((f) => readPr(f.replace('.json', '')));
const [a, b] = args;
if (a === 'api' && b === 'user') console.log('sam');
else if (a === 'pr' && b === 'create') {
  const pr = { number: all().length + 12, title: opt('--title'), body: opt('--body'), headRefName: opt('--head'), state: 'OPEN', author: { login: 'sam' } };
  pr.url = 'https://github.com/owner/my-app/pull/' + pr.number;
  writePr(pr); follow(pr); console.log(pr.url);
} else if (a === 'pr' && b === 'edit') { const pr = readPr(args[2]); pr.title = opt('--title'); pr.body = opt('--body'); writePr(pr); follow(pr); }
else if (a === 'pr' && b === 'view') {
  const pr = readPr(args[2]);
  if (opt('--jq') === '.state') console.log(pr.state); else console.log(JSON.stringify(pr));
} else if (a === 'pr' && b === 'list') console.log(JSON.stringify(all().filter((pr) => pr.state === 'OPEN')));
else if (a === 'pr' && b === 'close') { const pr = readPr(args[2]); pr.state = 'CLOSED'; pr.comment = opt('--comment'); writePr(pr); }
else { console.error('fake gh: ' + args.join(' ')); process.exit(1); }
`;

/**
 * The owner's app (v1, FEATURES.md, data/ ignored) with GitHub as origin, and a copy of it made the way studio clone makes one:
 * upstream, no origin, main and develop at v1.
 */
const setup = () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'studio-proposal-')));
  const bare = path.join(root, 'github.git');
  const owner = path.join(root, 'owner');
  const copy = path.join(root, 'copy');
  const ghDir = path.join(root, 'gh');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(ghDir);
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), FAKE_GH, { mode: 0o755 });
  const gitconfig = path.join(root, 'gitconfig');
  fs.writeFileSync(gitconfig, `[url "${bare}"]\n\tinsteadOf = ${GITHUB}\n[init]\n\tdefaultBranch = main\n`);
  const saved = { ...process.env };
  Object.assign(process.env, IDENTITY, { STUDIO_HOME: path.join(root, 'home'), GIT_CONFIG_GLOBAL: gitconfig, FAKE_GH_DIR: ghDir, FAKE_GH_BARE: bare, PATH: `${bin}${path.delimiter}${process.env.PATH}` });

  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  execFileSync('git', ['init', '-q', '-b', 'main', owner]);
  fs.writeFileSync(path.join(owner, '.gitignore'), 'data/\n');
  fs.writeFileSync(path.join(owner, 'page.html'), '<h1>Recipes</h1>\n');
  fs.writeFileSync(path.join(owner, 'FEATURES.md'), '# Features\n\n## v1 Getting Started\n\nA starting point.\n');
  fs.mkdirSync(path.join(owner, 'data'));
  fs.writeFileSync(path.join(owner, 'data', 'app.db'), 'owner rows: 3');
  git(owner, 'add', '-A');
  git(owner, 'commit', '-q', '-m', 'Getting Started');
  git(owner, 'tag', '-a', 'v1', '-m', 'v1 Getting Started');
  git(owner, 'branch', 'develop');
  git(owner, 'checkout', '-q', 'develop');
  git(owner, 'remote', 'add', 'origin', GITHUB);
  git(owner, 'push', '-q', '--follow-tags', 'origin', 'main', 'develop');

  execFileSync('git', ['clone', '-q', GITHUB, copy]);
  git(copy, 'remote', 'rename', 'origin', 'upstream');
  git(copy, 'remote', 'set-url', 'upstream', GITHUB); // as studio clone owner/my-app leaves it (clone stored the rewritten URL)
  git(copy, 'checkout', '-q', '-B', 'develop', 'main');

  /** Builds and keeps a feature in an app: `change` edits its files. */
  const keepFeature = (app, name, change) => {
    feature.start(app, name);
    change();
    feature.checkpoint(app, { label: name });
    return feature.keep(app, { summary: `${name}, described.`, anyway: true });
  };
  const write = (app, file, text) => fs.writeFileSync(path.join(app, file), text);
  const ghLog = () => fs.readFileSync(path.join(ghDir, 'log.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const ghCalls = (verb) => ghLog().filter((args) => `${args[0]} ${args[1]}` === verb);
  // Keep, Discard and Try it push (and close the pull request) in the background: wait for those to end before the folders go.
  const cleanup = () => {
    for (let waited = 0; waited < 15_000 && spawnSync('pgrep', ['-f', root]).status === 0; waited += 50) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    fs.rmSync(root, { recursive: true, force: true });
  };
  return { root, bare, owner, copy, ghDir, keepFeature, write, ghCalls, cleanup };
};

test('githubRepo and slug', () => {
  assert.equal(githubRepo('https://github.com/sam-rivers/recipe-box.git'), 'sam-rivers/recipe-box');
  assert.equal(githubRepo('https://github.com/sam-rivers/recipe-box'), 'sam-rivers/recipe-box');
  assert.equal(githubRepo('git@github.com:sam-rivers/recipe-box.git'), 'sam-rivers/recipe-box');
  assert.equal(githubRepo('/Users/sam/Studio/recipe-box'), null);
  assert.equal(githubRepo('https://gitlab.com/sam/recipe-box.git'), null);
  assert.equal(slug('Dark mode, with a toggle!'), 'dark-mode-with-a-toggle');
  assert.equal(slug('???'), 'changes');
});

test('Send: the versions kept in a copy go to a proposal branch on the owner\'s repo, without tags, as one pull request; sending again updates it', () => {
  const t = setup();
  try {
    assert.equal(copyInfo(t.owner), null, "the owner's own app is no copy");
    assert.throws(() => send(t.copy), /haven't kept anything/);
    assert.deepEqual(copyInfo(t.copy).unsent, []);

    t.keepFeature(t.copy, 'Dark mode', () => t.write(t.copy, 'page.html', '<h1 class="dark">Recipes</h1>\n'));
    const info = copyInfo(t.copy);
    assert.equal(info.repo, 'owner/my-app');
    assert.equal(info.owner, 'owner');
    assert.deepEqual(info.unsent, [{ tag: 'v2', name: 'Dark mode' }]);

    const tagsBefore = git(t.bare, 'tag');
    const sent = send(t.copy);
    assert.deepEqual(sent, { number: 12, url: 'https://github.com/owner/my-app/pull/12', branch: 'proposal/sam/dark-mode', versions: [{ tag: 'v2', name: 'Dark mode' }], updated: false });
    assert.equal(git(t.bare, 'rev-parse', 'refs/heads/proposal/sam/dark-mode'), git(t.copy, 'rev-parse', 'main'));
    assert.equal(git(t.bare, 'tag'), tagsBefore, "the copy's v2 isn't pushed");
    assert.equal(git(t.bare, 'rev-parse', 'main'), git(t.owner, 'rev-parse', 'main'), "the owner's main is untouched");
    const [create] = t.ghCalls('pr create');
    assert.equal(create[create.indexOf('--head') + 1], 'proposal/sam/dark-mode');
    assert.equal(create[create.indexOf('--repo') + 1], 'owner/my-app');
    assert.equal(create[create.indexOf('--title') + 1], 'Dark mode');
    assert.match(create[create.indexOf('--body') + 1], /^## Dark mode\n\nDark mode, described\.\n\n---\nKept as v2/);
    assert.deepEqual(copyInfo(t.copy).unsent, [], 'everything kept is sent');
    assert.equal(copyInfo(t.copy).sent.number, 12);
    assert.throws(() => send(t.copy), /#12 already has everything you've kept/);

    t.keepFeature(t.copy, 'Big title', () => t.write(t.copy, 'title.css', 'h1 { font-size: 3em }\n'));
    assert.deepEqual(copyInfo(t.copy).unsent, [{ tag: 'v3', name: 'Big title' }]);
    const again = send(t.copy);
    assert.equal(again.updated, true);
    assert.equal(again.number, 12);
    assert.deepEqual(again.versions.map((v) => v.tag), ['v2', 'v3'], 'the open pull request carries both');
    assert.equal(t.ghCalls('pr create').length, 1, 'no second pull request');
    const [edit] = t.ghCalls('pr edit');
    assert.equal(edit[edit.indexOf('--title') + 1], 'Dark mode, Big title');
    assert.equal(git(t.bare, 'rev-parse', 'refs/heads/proposal/sam/dark-mode'), git(t.copy, 'rev-parse', 'main'));
    assert.equal(git(t.bare, 'tag'), tagsBefore);

    // Once the owner closes it, the next send is a new pull request with only what was kept since.
    close(t.owner, { number: 12, repo: 'owner/my-app' }, 'Kept as v2. Thank you!');
    t.keepFeature(t.copy, 'Search', () => t.write(t.copy, 'search.js', 'export const search = () => []\n'));
    const third = send(t.copy);
    assert.equal(third.updated, false);
    assert.equal(third.branch, 'proposal/sam/search');
    assert.deepEqual(third.versions.map((v) => v.tag), ['v4']);
  } finally {
    t.cleanup();
  }
});

test('Send refuses a copy of a folder, and says what GitHub refused', () => {
  const t = setup();
  try {
    git(t.copy, 'remote', 'set-url', 'upstream', t.owner);
    t.keepFeature(t.copy, 'Dark mode', () => t.write(t.copy, 'page.html', '<h1 class="dark">Recipes</h1>\n'));
    assert.equal(copyInfo(t.copy).repo, null);
    assert.throws(() => send(t.copy), /isn't on GitHub/);
    assert.throws(() => send(t.owner), /your own/);
  } finally {
    t.cleanup();
  }
});

test("Try it: the proposal opens as a feature on the owner's latest version and data; FEATURES.md stays theirs; Keep closes it", () => {
  const t = setup();
  try {
    t.keepFeature(t.copy, 'Dark mode', () => t.write(t.copy, 'page.html', '<h1 class="dark">Recipes</h1>\n'));
    send(t.copy);
    // Meanwhile the owner kept a version of their own.
    t.keepFeature(t.owner, 'A footer', () => t.write(t.owner, 'footer.html', '<footer>Made at home</footer>\n'));
    const featuresBefore = fs.readFileSync(path.join(t.owner, 'FEATURES.md'), 'utf8');

    assert.deepEqual(list(t.owner).map(({ number, title, author, branch }) => ({ number, title, author, branch })), [{ number: 12, title: 'Dark mode', author: 'sam', branch: 'proposal/sam/dark-mode' }]);
    const tried = tryIt(t.owner, 12);
    assert.deepEqual(tried.conflicts, []);
    assert.equal(tried.feature.name, 'Dark mode');
    assert.deepEqual(tried.feature.proposal, { number: 12, url: 'https://github.com/owner/my-app/pull/12', author: 'sam', title: 'Dark mode', repo: 'owner/my-app' });
    assert.deepEqual(tried.feature.checkpoints.map((c) => c.label), ["Dark mode, from @sam's proposal (#12)"]);
    assert.equal(git(t.owner, 'symbolic-ref', '--short', 'HEAD'), 'develop');
    assert.equal(fs.readFileSync(path.join(t.owner, 'page.html'), 'utf8'), '<h1 class="dark">Recipes</h1>\n', 'their change');
    assert.equal(fs.readFileSync(path.join(t.owner, 'footer.html'), 'utf8'), '<footer>Made at home</footer>\n', "the owner's version since is kept");
    assert.equal(fs.readFileSync(path.join(t.owner, 'FEATURES.md'), 'utf8'), featuresBefore, "FEATURES.md is the owner's");
    assert.equal(fs.readFileSync(path.join(t.owner, 'data', 'app.db'), 'utf8'), 'owner rows: 3', "the owner's data");
    assert.equal(git(t.owner, 'status', '--porcelain'), '');
    assert.equal(git(t.owner, 'rev-list', '--count', 'main..develop'), '1', 'one checkpoint on top of main');
    assert.throws(() => tryIt(t.owner, 12), /still being built/);

    const kept = feature.keep(t.owner, { summary: 'A dark page.', anyway: true });
    assert.equal(kept.version, 'v3');
    assert.equal(git(t.owner, 'rev-parse', 'main^'), git(t.owner, 'rev-parse', 'v2^{}'), 'main stays one commit per version');
    assert.match(git(t.owner, 'show', 'main:FEATURES.md'), /## v2 A footer\n\nA footer, described\.\n\n## v3 Dark mode\n\nA dark page\.$/);
    assert.ok(close(t.owner, tried.feature.proposal, 'Kept as v3. Thank you!'));
    assert.deepEqual(t.ghCalls('pr close'), [['pr', 'close', '12', '--repo', 'owner/my-app', '--comment', 'Kept as v3. Thank you!']]);
    assert.deepEqual(list(t.owner), []);
  } finally {
    t.cleanup();
  }
});

test('Try it with conflicts: the markers are left for Claude and nothing is checkpointed; Discard puts it all back', () => {
  const t = setup();
  try {
    t.keepFeature(t.copy, 'Dark mode', () => t.write(t.copy, 'page.html', '<h1 class="dark">Recipes</h1>\n'));
    send(t.copy);
    t.keepFeature(t.owner, 'Bigger title', () => t.write(t.owner, 'page.html', '<h1 class="big">Recipes</h1>\n'));
    const main = git(t.owner, 'rev-parse', 'main');

    const tried = tryIt(t.owner, 12);
    assert.deepEqual(tried.conflicts, ['page.html']);
    assert.match(fs.readFileSync(path.join(t.owner, 'page.html'), 'utf8'), /^<<<<<<< [\s\S]*class="big"[\s\S]*=======[\s\S]*class="dark"[\s\S]*>>>>>>> /);
    assert.deepEqual(tried.feature.checkpoints, []);
    assert.equal(feature.read(t.owner).feature.proposal.number, 12);

    feature.discard(t.owner);
    assert.equal(git(t.owner, 'rev-parse', 'develop'), main);
    assert.equal(git(t.owner, 'status', '--porcelain'), '');
    assert.equal(fs.readFileSync(path.join(t.owner, 'page.html'), 'utf8'), '<h1 class="big">Recipes</h1>\n');
  } finally {
    t.cleanup();
  }
});

test('Try it refuses a pull request not sent from Studio, or one closed, and starts nothing', () => {
  const t = setup();
  try {
    t.keepFeature(t.copy, 'Dark mode', () => t.write(t.copy, 'page.html', '<h1 class="dark">Recipes</h1>\n'));
    send(t.copy);
    close(t.owner, { number: 12, repo: 'owner/my-app' }, 'No thanks.');
    assert.throws(() => tryIt(t.owner, 12), /#12 is closed/);
    const pr = JSON.parse(fs.readFileSync(path.join(t.ghDir, 'prs', '12.json'), 'utf8'));
    fs.writeFileSync(path.join(t.ghDir, 'prs', '12.json'), JSON.stringify({ ...pr, state: 'OPEN', headRefName: 'my-branch' }));
    assert.throws(() => tryIt(t.owner, 12), /wasn't sent from a copy made with Studio/);
    assert.equal(feature.read(t.owner).feature, null);
  } finally {
    t.cleanup();
  }
});

test('A close GitHub refuses is kept and tried again', () => {
  const t = setup();
  try {
    t.keepFeature(t.copy, 'Dark mode', () => t.write(t.copy, 'page.html', '<h1 class="dark">Recipes</h1>\n'));
    send(t.copy);
    fs.writeFileSync(path.join(t.ghDir, 'down'), '');
    assert.equal(close(t.owner, { number: 12, repo: 'owner/my-app' }, "Tried it, and didn't keep it this time."), false);
    assert.equal(retry(t.owner), 1, 'still down');
    fs.rmSync(path.join(t.ghDir, 'down'));
    assert.equal(retry(t.owner), 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(t.ghDir, 'prs', '12.json'), 'utf8')).comment, "Tried it, and didn't keep it this time.");
  } finally {
    t.cleanup();
  }
});

/** A free localhost port, for the server a test starts. */
const freePort = () =>
  new Promise((resolve) => {
    const probe = require('node:net').createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
const until = async (check, ms = 10_000) => {
  for (let waited = 0; waited < ms && !check(); waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
  return check();
};

test("the cockpit's server: a copy's state and Send; the owner's proposals, Try it, and Discard closing the pull request", async () => {
  const t = setup();
  const config = (appDir) => {
    fs.mkdirSync(process.env.STUDIO_HOME, { recursive: true });
    fs.writeFileSync(path.join(process.env.STUDIO_HOME, 'config.json'), JSON.stringify({ appDir }));
  };
  const port = await freePort();
  const server = require('node:child_process').spawn(process.execPath, [path.join(__dirname, 'studio-server.js')], { env: { ...process.env, STUDIO_PORT: String(port), STUDIO_WHISPER_URL: '' }, stdio: ['ignore', 'ignore', 'pipe'] });
  try {
    await new Promise((resolve) => server.stderr.on('data', (chunk) => String(chunk).includes('studio server on') && resolve()));
    const api = async (endpoint, body) => {
      const res = await fetch(`http://127.0.0.1:${port}/_env/api/${endpoint}`, body === undefined ? {} : { method: 'POST', headers: { 'X-Studio': '1' }, body: JSON.stringify(body) });
      return { status: res.status, json: await res.json() };
    };

    config(t.copy);
    t.keepFeature(t.copy, 'Dark mode', () => t.write(t.copy, 'page.html', '<h1 class="dark">Recipes</h1>\n'));
    const { json: state } = await api('state');
    assert.deepEqual(state.app.copy.unsent, [{ tag: 'v2', name: 'Dark mode' }]);
    assert.equal(state.app.copy.owner, 'owner');
    const sent = await api('proposal/send', {});
    assert.equal(sent.status, 200, JSON.stringify(sent.json));
    assert.equal(sent.json.number, 12);
    assert.equal((await api('proposal/send', {})).status, 409, 'nothing new to send');
    assert.equal((await fetch(`http://127.0.0.1:${port}/_env/api/proposal/send`, { method: 'POST', body: '{}' })).status, 403, 'needs the X-Studio header');

    config(t.owner);
    assert.equal((await api('state')).json.app.copy, null);
    assert.deepEqual((await api('proposals?fresh=1')).json.proposals.map((p) => p.number), [12]);
    assert.equal((await api('proposal/try', { number: 'x' })).status, 400);
    const tried = await api('proposal/try', { number: 12 });
    assert.equal(tried.status, 200, JSON.stringify(tried.json));
    assert.deepEqual(tried.json.conflicts, []);
    assert.equal(tried.json.message, null);
    assert.equal((await api('state')).json.app.feature.proposal.number, 12);
    assert.match((await api('proposal/try', { number: 12 })).json.error, /still being built/);

    assert.equal((await api('feature/discard', {})).status, 200);
    assert.ok(await until(() => t.ghCalls('pr close').length === 1), 'the pull request is closed in the background');
    assert.deepEqual(t.ghCalls('pr close')[0].slice(2), ['12', '--repo', 'owner/my-app', '--comment', "Tried it, and didn't keep it this time."]);
  } finally {
    server.kill();
    t.cleanup();
  }
});
