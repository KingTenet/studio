'use strict';

/**
 * Proposals: the versions kept in a copy of someone's app (`studio clone`) sent back to them as a GitHub pull request, which
 * they try in their own studio as a feature.
 *
 * A copy has its source as the `upstream` remote and no `origin`. Sending pushes the copy's main to a branch
 * proposal/<GitHub login>/<the first version's name> on upstream (never a tag: the copy's v3 isn't the owner's v3) and opens a
 * pull request, titled with the versions' names and described by their FEATURES.md entries. While that pull request is open,
 * sending again pushes the same branch, which updates it. Once it's closed, the next send carries the versions kept since.
 *
 * In the owner's app (an `origin` on GitHub), the open pull requests from proposal/* branches are the proposals. Trying one
 * starts a feature named after it (develop reset to main, data/ snapshotted, as for any feature) and squash-merges the pull
 * request's head into it, a 3-way merge from where the copy was made, so versions kept since then stay. FEATURES.md is left as
 * the owner's (both sides add to it; Keep writes the entry). A clean merge is the feature's first checkpoint; files that
 * conflict are left with their markers, for Claude to resolve in Build. The feature notes the pull request ({ number, url,
 * author, title }), so Keep or Discard can close it with a comment (settle); a close that fails is retried (retry).
 *
 * State, beside the feature's in STUDIO_HOME/features/<app>/:
 *   sent.json       in a copy: the last pull request sent { number, url, branch, head, since, at }, since being where its
 *                   versions start (the commit after which they were kept)
 *   settle.json     { pending: [{ number, repo, comment, at, error }] }: closes still to do
 *
 * Usage: node lib/proposal.js send [app]     push the copy's kept versions and open (or update) the pull request
 *        node lib/proposal.js list [app]     the owner's open proposals
 *        node lib/proposal.js retry [app]    close the pull requests whose close failed
 *        node lib/proposal.js json send|list|try <app> [number]   the same for the cockpit's server, as { value } or { error }
 *
 * Run tests: node --test lib/proposal.test.js
 */

const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const feature = require('./feature');

const GH_TIMEOUT_MS = 60_000;
const BRANCH_PREFIX = 'proposal/';

const readJson = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
};
const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(file + '.tmp', file);
};
const sentFile = (appDir) => path.join(feature.stateDir(appDir), 'sent.json');
const settleFile = (appDir) => path.join(feature.stateDir(appDir), 'settle.json');

const git = (appDir, ...args) => execFileSync('git', ['-C', appDir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();
const tryGit = (appDir, ...args) => {
  try {
    return git(appDir, ...args);
  } catch {
    return null;
  }
};
/** Runs gh, answering its output; a failure throws with gh's first line of error. */
const gh = (args, cwd) => {
  try {
    return execFileSync('gh', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: GH_TIMEOUT_MS, env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' } }).trim();
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error("Studio can't find gh, GitHub's command. Run ./install.sh in the studio's folder.");
    throw new Error(String(error.stderr || error.message).trim().split('\n')[0]);
  }
};

/** owner/repo for a GitHub remote's URL (https, ssh or git@), or null for anything else (a folder, another host). */
const githubRepo = (url) => /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url ?? '')?.[1] ?? null;

const prNumber = (url) => Number(/\/pull\/(\d+)/.exec(url ?? '')?.[1] ?? 0) || null;

/** A version's name as part of a branch name: lowercase words joined by dashes. */
const slug = (name) =>
  String(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '') || 'changes';

/** Each version's FEATURES.md entry on main, by tag: { v3: 'what it does' }. */
const featureEntries = (appDir) => {
  const text = tryGit(appDir, 'show', 'main:FEATURES.md') ?? '';
  const entries = {};
  for (const section of text.split(/^(?=## v\d+ )/m)) {
    const match = /^## (v\d+) [^\n]*\n+([\s\S]*)$/.exec(section);
    if (match) entries[match[1]] = match[2].trim();
  }
  return entries;
};

/** The copy's versions kept after `since` (a commit), oldest first. */
const keptSince = (appDir, since) => {
  const after = new Set((tryGit(appDir, 'rev-list', `${since}..main`) ?? '').split('\n').filter(Boolean));
  return feature.versions(appDir).filter((version) => after.has(version.sha));
};

/**
 * In a copy made by studio clone (upstream, no origin): { upstream, repo, owner, unsent, sent }, repo being owner/repo when
 * upstream is on GitHub (else null: nothing can be sent), unsent the versions kept since the pull request last sent (or since
 * cloning), [{ tag, name }], and sent that pull request (sent.json), or null. Null for an app of the user's own. Reads git
 * only, so the cockpit can ask every second.
 */
const copyInfo = (appDir) => {
  if (tryGit(appDir, 'config', '--get', 'remote.origin.url') !== null) return null;
  const upstream = tryGit(appDir, 'config', '--get', 'remote.upstream.url');
  if (upstream === null) return null;
  const repo = githubRepo(upstream);
  const sent = readJson(sentFile(appDir), null);
  const since = sent?.head ?? tryGit(appDir, 'merge-base', 'main', 'refs/remotes/upstream/main');
  const unsent = since ? keptSince(appDir, since).map(({ tag, name }) => ({ tag, name })) : [];
  return { upstream, repo, owner: repo?.split('/')[0] ?? null, unsent, sent };
};

/** Whether a pull request is still open; when GitHub can't say, it's taken to be. */
const isOpen = (repo, number) => {
  try {
    return gh(['pr', 'view', String(number), '--repo', repo, '--json', 'state', '--jq', '.state']) === 'OPEN';
  } catch {
    return true;
  }
};

/**
 * Sends the copy's versions kept since cloning (or since its last pull request was closed) to its source: pushes main to
 * proposal/<login>/<slug> on upstream, without tags, and opens a pull request, or updates the one still open. Returns
 * { number, url, branch, versions: [{ tag, name }], updated }.
 */
const send = (appDir, now = new Date()) => {
  const info = copyInfo(appDir);
  if (!info) throw new Error("This app is your own, not a copy of someone else's, so there's nobody to send it to.");
  if (!info.repo) throw new Error(`This copy came from ${info.upstream}, which isn't on GitHub, so it can't be sent back as a pull request.`);
  try {
    git(appDir, 'fetch', '-q', 'upstream', 'main');
  } catch (error) {
    throw new Error(`Couldn't reach ${info.repo} on GitHub: ${String(error.stderr || error.message).trim().split('\n')[0]}`);
  }
  let sent = info.sent;
  if (sent && !sent.closed && !isOpen(info.repo, sent.number)) {
    sent = { ...sent, closed: true };
    writeJson(sentFile(appDir), sent);
  }
  const open = sent && !sent.closed ? sent : null;
  const since = open ? open.since : (sent?.head ?? git(appDir, 'merge-base', 'main', 'refs/remotes/upstream/main'));
  const kept = keptSince(appDir, since);
  if (!kept.length) throw new Error(sent ? 'Nothing has been kept since you last sent it. Keep a feature first.' : 'You haven\'t kept anything in this copy yet. Keep a feature first, then send it.');
  const head = git(appDir, 'rev-parse', 'main');
  if (open && open.head === head) throw new Error(`#${open.number} already has everything you've kept: ${open.url}`);

  const branch = open?.branch ?? `${BRANCH_PREFIX}${gh(['api', 'user', '--jq', '.login'])}/${slug(kept[0].name)}`;
  const entries = featureEntries(appDir);
  const title = kept.map((version) => version.name).join(', ').slice(0, 120);
  const body = [
    ...kept.map((version) => `## ${version.name}\n\n${entries[version.tag] || '(no description)'}`),
    `---\nKept as ${kept.map((version) => version.tag).join(', ')} in a copy made with Studio. To try it, open Proposals under Versions in your studio, or run \`studio try ${open?.number ?? '<number>'}\`.`,
  ].join('\n\n');

  try {
    // An explicit refspec and --no-follow-tags: only this branch goes, never the copy's own version tags.
    git(appDir, 'push', '-q', '--force', '--no-follow-tags', 'upstream', `main:refs/heads/${branch}`);
  } catch (error) {
    const reason = String(error.stderr || error.message).trim().split('\n')[0];
    throw new Error(/denied|403|permission/i.test(reason) ? `GitHub refused it: you need to be a collaborator on ${info.repo}. Ask ${info.owner} to invite you.` : `Couldn't send it to ${info.repo}: ${reason}`);
  }
  let number = open?.number;
  let url = open?.url;
  if (open) gh(['pr', 'edit', String(number), '--repo', info.repo, '--title', title, '--body', body]);
  else {
    url = gh(['pr', 'create', '--repo', info.repo, '--base', 'main', '--head', branch, '--title', title, '--body', body]).split('\n').at(-1);
    number = prNumber(url);
  }
  writeJson(sentFile(appDir), { number, url, branch, head, since, at: now.toISOString() });
  return { number, url, branch, versions: kept.map(({ tag, name }) => ({ tag, name })), updated: Boolean(open) };
};

/** owner/repo of the app's origin on GitHub, or an error saying why there are no proposals. */
const originRepo = (appDir) => {
  const origin = tryGit(appDir, 'config', '--get', 'remote.origin.url');
  if (origin === null) throw new Error("This app has no GitHub repo of its own, so nobody can send it proposals.");
  const repo = githubRepo(origin);
  if (!repo) throw new Error(`This app's repo, ${origin}, isn't on GitHub, so nobody can send it proposals.`);
  return repo;
};

/** The owner's open proposals, newest first: [{ number, title, author, url, branch, body }]. */
const list = (appDir) => {
  const repo = originRepo(appDir);
  const prs = JSON.parse(gh(['pr', 'list', '--repo', repo, '--state', 'open', '--limit', '50', '--json', 'number,title,author,headRefName,url,body']) || '[]');
  return prs.filter((pr) => pr.headRefName?.startsWith(BRANCH_PREFIX)).map((pr) => ({ number: pr.number, title: pr.title, author: pr.author?.login ?? '', url: pr.url, branch: pr.headRefName, body: pr.body ?? '' }));
};

/**
 * Tries proposal `number` as a feature: fetches its head, starts a feature named after it and squash-merges it onto develop,
 * leaving FEATURES.md as it was. Clean, that's the first checkpoint; conflicting files keep their markers. Returns
 * { feature, conflicts: [file] }. Nothing is left started when it can't be fetched or merged.
 */
const tryIt = (appDir, number) => {
  const repo = originRepo(appDir);
  const pr = JSON.parse(gh(['pr', 'view', String(number), '--repo', repo, '--json', 'number,title,author,headRefName,url,state']));
  if (pr.state !== 'OPEN') throw new Error(`#${pr.number} is ${String(pr.state).toLowerCase()}, so there's nothing to try.`);
  if (!pr.headRefName?.startsWith(BRANCH_PREFIX)) throw new Error(`#${pr.number} wasn't sent from a copy made with Studio, so it can't be tried here.`);
  const ref = `refs/proposals/${pr.number}`;
  try {
    git(appDir, 'fetch', '-q', '--force', 'origin', `refs/pull/${pr.number}/head:${ref}`);
  } catch (error) {
    throw new Error(`Couldn't fetch #${pr.number} from ${repo}: ${String(error.stderr || error.message).trim().split('\n')[0]}`);
  }
  const proposal = { number: pr.number, url: pr.url, author: pr.author?.login ?? '', title: pr.title, repo };
  const started = feature.start(appDir, pr.title, new Date(), { proposal });
  let conflicts;
  try {
    conflicts = feature.withLock(appDir, () => {
      let failed = null;
      try {
        git(appDir, 'merge', '--squash', '--no-commit', ref);
      } catch (error) {
        failed = error;
      }
      // FEATURES.md as the owner's: Keep adds this feature's entry, so the copy's own entries never arrive.
      if (tryGit(appDir, 'cat-file', '-e', 'HEAD:FEATURES.md') !== null) {
        git(appDir, 'reset', '-q', 'HEAD', '--', 'FEATURES.md');
        git(appDir, 'checkout', 'HEAD', '--', 'FEATURES.md');
      } else {
        git(appDir, 'rm', '-q', '-f', '--cached', '--ignore-unmatch', 'FEATURES.md');
        fs.rmSync(path.join(appDir, 'FEATURES.md'), { force: true });
      }
      const unmerged = git(appDir, 'diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean);
      // A merge that failed with nothing left to resolve failed for another reason (unrelated histories, say).
      if (failed && !unmerged.length && !git(appDir, 'status', '--porcelain')) throw new Error(String(failed.stderr || failed.message).trim().split('\n')[0]);
      return unmerged;
    });
  } catch (error) {
    feature.discard(appDir);
    throw new Error(`Couldn't open #${pr.number} as a feature: ${error.message}`);
  }
  if (!conflicts.length) feature.checkpoint(appDir, { label: `${pr.title}, from @${proposal.author}'s proposal (#${pr.number})` });
  return { feature: feature.read(appDir).feature ?? started, conflicts };
};

/** What Claude is told when a proposal's changes conflict with the versions kept since: resolve them, keeping both sides. */
const conflictMessage = (proposal, conflicts) =>
  `I'm trying @${proposal.author}'s proposal "${proposal.title}" (${proposal.url}). Its changes clash with what I've kept since they made their copy, in ${conflicts.join(', ')}: those files have git's conflict markers in them. Resolve them so the app has both their change and mine, check the app still works, and tell me in a few words what each side wanted and what you did.`;

/** Closes a proposal's pull request with a comment; when GitHub can't be reached, it's kept to try again (retry). */
const close = (appDir, { number, repo }, comment, now = new Date()) => {
  const file = settleFile(appDir);
  const pending = (readJson(file, {}).pending ?? []).filter((item) => item.number !== number || item.repo !== repo);
  try {
    gh(['pr', 'close', String(number), '--repo', repo, '--comment', comment]);
    writeJson(file, { pending });
    return true;
  } catch (error) {
    writeJson(file, { pending: [...pending, { number, repo, comment, at: now.toISOString(), error: error.message }] });
    return false;
  }
};

/** The comment closing a proposal, after Keep ({ version }) or Discard. */
const settleComment = (outcome) => (outcome.version ? `Kept as ${outcome.version}. Thank you!` : "Tried it, and didn't keep it this time.");

/** Closes a kept or discarded proposal in a process of its own, so the server answers at once however slow GitHub is. */
const settleInBackground = (appDir, proposal, outcome) =>
  spawn(process.execPath, [__filename, 'close', appDir, String(proposal.number), proposal.repo, settleComment(outcome)], { detached: true, stdio: 'ignore' }).unref();

/** Tries again every close that failed; answers how many are still to do. */
const retry = (appDir) => {
  for (const item of readJson(settleFile(appDir), {}).pending ?? []) close(appDir, item, item.comment);
  return (readJson(settleFile(appDir), {}).pending ?? []).length;
};
const hasPending = (appDir) => (readJson(settleFile(appDir), {}).pending ?? []).length > 0;
const retryInBackground = (appDir) => spawn(process.execPath, [__filename, 'retry', appDir], { detached: true, stdio: 'ignore' }).unref();

/**
 * For the cockpit's server, which mustn't wait on GitHub itself: runs send, list or try (with the pull request's number) in a
 * process of its own and answers { value } or { error } as JSON. Try also answers what Claude is to be told about conflicts.
 */
const asJson = (command, appDir, arg) => {
  try {
    if (command === 'send') return { value: send(appDir) };
    if (command === 'list') return { value: list(appDir) };
    if (command === 'try') {
      const tried = tryIt(appDir, Number(arg));
      return { value: { ...tried, message: tried.conflicts.length ? conflictMessage(tried.feature.proposal, tried.conflicts) : null } };
    }
    return { error: `unknown command ${command}` };
  } catch (error) {
    return { error: error.message };
  }
};

if (require.main === module) {
  const [command, ...args] = process.argv.slice(2);
  const appDir = (arg) => path.resolve(arg ?? readJson(path.join(process.env.STUDIO_HOME ?? path.join(os.homedir(), '.studio'), 'config.json'), {}).appDir ?? path.join(os.homedir(), 'Studio', 'my-app'));
  try {
    if (command === 'send') {
      const sent = send(appDir(args[0]));
      const what = sent.versions.map((version) => `${version.tag} ${version.name}`).join(', ');
      console.log(`${sent.updated ? 'Updated' : 'Sent'} #${sent.number} with ${what}:\n  ${sent.url}`);
    } else if (command === 'list') {
      const proposals = list(appDir(args[0]));
      if (!proposals.length) console.log('No proposals are waiting.');
      for (const p of proposals) console.log(`  #${p.number}  ${p.title}  (from @${p.author})\n         ${p.url}`);
      if (proposals.length) console.log('\nTry one with: studio try <number>');
    } else if (command === 'close' && args.length === 4) {
      close(path.resolve(args[0]), { number: Number(args[1]), repo: args[2] }, args[3]);
    } else if (command === 'json' && args.length >= 2) {
      process.stdout.write(JSON.stringify(asJson(args[0], path.resolve(args[1]), args[2])) + '\n');
    } else if (command === 'retry') {
      retry(appDir(args[0]));
    } else {
      process.stderr.write('usage: proposal.js send [app dir]|list [app dir]|retry [app dir]\n');
      process.exit(2);
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}

module.exports = { close, conflictMessage, copyInfo, githubRepo, hasPending, list, retry, retryInBackground, send, settleComment, settleInBackground, slug, tryIt };
