#!/usr/bin/env node
// Stateless GitHub Actions mirror runner.
//
// Mirrors every repository owned by SOURCE_OWNER into each backup account.
// Visibility is preserved (private source -> private mirror, public source ->
// public mirror), Actions is disabled on every backup mirror, and tokens are
// only held in memory / GIT_ASKPASS env for each git command. Nothing secret
// is written to disk or printed.
//
// Stateless design: for each repo we compare `git ls-remote` of the source
// with each backup mirror. Repositories that already match are skipped without
// cloning; mismatched repositories are cloned to a temporary bare repo,
// pushed with `git push --mirror`, and the temporary clone is deleted.

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SOURCE_OWNER = (process.env.SOURCE_OWNER || 'Hayredin950').trim();
const SOURCE_TOKEN = (process.env.SOURCE_TOKEN || '').trim();
const BACKUP_SPECS = (process.env.MIRROR_BACKUPS || '')
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean)
  .map((entry) => {
    const [owner, envName] = entry.split(':');
    return { owner: owner.trim(), envName: (envName || '').trim() };
  })
  .filter((entry) => entry.owner && entry.envName);
const PREFIX = process.env.MIRROR_PREFIX || 'mirror-';
const ONLY_REPO = (process.env.ONLY_REPO || '').trim();
const SKIP_FORKS = ['1', 'true', 'yes'].includes(String(process.env.SKIP_FORKS || '').toLowerCase());
const SKIP_ARCHIVED = ['1', 'true', 'yes'].includes(String(process.env.SKIP_ARCHIVED || '').toLowerCase());
// DRAIN_MODE is used by the chained drain workflow: wait out any active
// cooldown, and treat a rate-limit stop as an expected hand-off to the next
// drain job (exit 0 after persisting the new cooldown) instead of a failure.
const DRAIN_MODE = ['1', 'true', 'yes'].includes(String(process.env.DRAIN_MODE || '').toLowerCase());
// Explicit one-off escape hatch for exact mirrors of already-public sources
// whose history contains secrets GitHub refuses to accept on a new mirror.
// Never applies to private sources; each blocked secret is bypassed via the
// official push-protection bypass API for that backup repository.
const ALLOW_PUSH_PROTECTION_BYPASS = ['1', 'true', 'yes'].includes(
  String(process.env.ALLOW_PUSH_PROTECTION_BYPASS || '').toLowerCase(),
);
const GIT_TIMEOUT_MS = Number(process.env.GIT_TIMEOUT_MS || 0);
// GitHub secondary rate limits warn against rapid bursts of mutating requests
// (repo creation, visibility updates, disabling Actions). Space them out.
const MUTATION_MIN_INTERVAL_MS = Number(process.env.MUTATION_MIN_INTERVAL_MS || 3000);
let lastMutationAt = 0;
let fatalRateLimit = null;

async function wait(ms) {
  if (ms > 0) await sleep(ms);
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isSecondaryRateLimit(status, text) {
  if (status !== 403 && status !== 429) return false;
  return /secondary rate limit|abuse detection|rate limit/i.test(text) || status === 429;
}

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

function warn(message) {
  console.warn(`[${new Date().toISOString()}] WARNING: ${message}`);
}

const BACKOFF_FILE = path.join(process.cwd(), '.mirror-backoff-until');
const STATUS_FILE = path.join(process.cwd(), '.mirror-status');

function readBackoffUntil() {
  try {
    const value = fs.readFileSync(BACKOFF_FILE, 'utf8').trim();
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  } catch {
    return 0;
  }
}

function writeBackoffUntil(untilMs) {
  fs.writeFileSync(BACKOFF_FILE, `${new Date(untilMs).toISOString()}\n`);
}

function writeStatus(complete, details) {
  const lines = [
    `complete=${complete ? 'true' : 'false'}`,
    `ok=${details.ok}`,
    `total=${details.total}`,
    `failed=${details.failed}`,
    `backoff_until=${details.backoffUntil ? new Date(details.backoffUntil).toISOString() : ''}`,
  ];
  fs.writeFileSync(STATUS_FILE, `${lines.join('\n')}\n`);
}

function labelOf(repo) {
  if (!repo.private) return repo.name;
  const digest = crypto.createHash('sha256').update(repo.name).digest('hex').slice(0, 8);
  return `private-repo-${digest}`;
}

function sanitize(text, repo) {
  let output = String(text ?? '');
  const label = repo ? labelOf(repo) : 'repository';
  if (repo) {
    const names = new Set([repo.name, `${PREFIX}${repo.name}`]);
    for (const name of names) {
      if (!name) continue;
      if (repo.private) output = output.split(name).join(label);
    }
  }
  output = output
    .replace(/https?:\/\/[^\s'"]+/gi, '<url>')
    .replace(/gh[pousr]_[A-Za-z0-9_]+/g, '***')
    .replace(/github_pat_[A-Za-z0-9_]+/g, '***')
    .replace(/napi_[A-Za-z0-9_-]+/g, '***')
    .replace(/rnd_[A-Za-z0-9_-]+/g, '***')
    .replace(/\s*\r?\n\s*/g, ' | ');
  return output.trim().slice(0, 2000);
}

function fail(repo, error) {
  console.error(`[${new Date().toISOString()}] ERROR ${repo ? labelOf(repo) : ''}: ${sanitize(error?.message ?? error, repo)}`);
}

async function api(token, method, apiPath, body = undefined) {
  const url = apiPath.startsWith('http') ? apiPath : `https://api.github.com${apiPath}`;
  const isMutation = method !== 'GET' && method !== 'HEAD';
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    if (fatalRateLimit) throw fatalRateLimit;
    if (isMutation) {
      if (lastMutationAt) {
        const waitUntil = lastMutationAt + MUTATION_MIN_INTERVAL_MS;
        await wait(waitUntil - Date.now());
      }
    }
    if (isMutation) lastMutationAt = Date.now();
    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'syncourse-repo-mirror',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    if (response.ok) {
      if (response.status === 204) return null;
      const text = await response.text();
      return text ? JSON.parse(text) : null;
    }
    const text = await response.text().catch(() => '');
    const secondary = isSecondaryRateLimit(response.status, text);
    if (secondary) {
      // Retrying while blocked only extends GitHub's abuse block. Stop the
      // run on the first hit and let the next scheduled run resume.
      fatalRateLimit = new Error(
        `${method} ${apiPath} hit GitHub secondary rate limit (HTTP ${response.status}); stopping this run so the next scheduled run can resume`,
      );
      throw fatalRateLimit;
    }
    const retryable = response.status === 429 || response.status >= 500;
    if (retryable && attempt < 6) {
      await wait(attempt * 3000);
      continue;
    }
    throw new Error(`${method} ${apiPath} -> HTTP ${response.status}: ${text.slice(0, 500)}`);
  }
  throw new Error(`${method} ${apiPath} failed after retries`);
}

async function listPages(token, initialPath) {
  const results = [];
  for (let page = 1; page <= 20; page += 1) {
    const separator = initialPath.includes('?') ? '&' : '?';
    const batch = await api(token, 'GET', `${initialPath}${separator}per_page=100&page=${page}`);
    if (!Array.isArray(batch) || batch.length === 0) break;
    results.push(...batch);
    if (batch.length < 100) break;
  }
  return results;
}

async function listSourceRepos() {
  // `/user/repos` (not `/users/<name>/repos`) is required to include private
  // repositories with an owner token.
  const repos = await listPages(SOURCE_TOKEN, '/user/repos?affiliation=owner&sort=pushed');
  return repos.filter((repo) => repo?.owner?.login?.toLowerCase() === SOURCE_OWNER.toLowerCase());
}

async function listBackupRepos(backupOwner, token) {
  const repos = await listPages(token, '/user/repos?affiliation=owner&sort=full_name');
  return repos.filter((repo) => repo?.owner?.login?.toLowerCase() === backupOwner.toLowerCase());
}

const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-mirror-'));
fs.chmodSync(workRoot, 0o700);
const askpassFile = path.join(workRoot, 'askpass.sh');
fs.writeFileSync(askpassFile, '#!/bin/sh\nprintf \'%s\\n\' "$MIRROR_GIT_TOKEN"\n', { mode: 0o700 });
fs.chmodSync(askpassFile, 0o700);

function gitEnv(token) {
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: askpassFile,
    MIRROR_GIT_TOKEN: token,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
  };
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_KEY_[1-9]/.test(key) || /^GIT_CONFIG_VALUE_[1-9]/.test(key)) delete env[key];
  }
  return env;
}

function repoUrl(owner, name) {
  return `https://x-access-token@github.com/${encodeURIComponent(owner)}/${encodeURIComponent(name)}.git`;
}

function runGit(args, token, { cwd = workRoot, timeout = GIT_TIMEOUT_MS } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    env: gitEnv(token),
    encoding: 'utf8',
    timeout,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw new Error(`git failed to start: ${result.error.message}`);
  if (result.status !== 0) {
    const fullOutput = `${result.stderr || ''}${result.stdout || ''}`;
    const detail = fullOutput.trim().slice(-2500);
    const error = new Error(`git ${args[0]} exited ${result.status}: ${detail}`);
    // Keep full output only for machine parsing (secret-scanning placeholder
    // IDs); never log it because it may contain repository names or URLs.
    error.gitOutput = fullOutput;
    throw error;
  }
  return result.stdout || '';
}

async function retryGit(label, fn, attempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        log(`${label}: attempt ${attempt} failed; retrying`);
        await sleep(attempt * 2500);
      }
    }
  }
  throw lastError;
}

function parseRefs(output) {
  const refs = new Map();
  for (const line of String(output).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [sha, ref] = line.split(/\t/);
    if (!sha || !ref) continue;
    if (ref.endsWith('^{}')) continue;
    if (ref.startsWith('refs/heads/') || ref.startsWith('refs/tags/')) refs.set(ref, sha);
  }
  return refs;
}

function mapsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const [ref, sha] of a.entries()) {
    if (b.get(ref) !== sha) return false;
  }
  return true;
}

async function remoteRefs(owner, name, token) {
  const output = await retryGit(`ls-remote ${owner}/${name}`, () =>
    runGit(['ls-remote', '--heads', '--tags', repoUrl(owner, name)], token, { timeout: 180_000 }),
  );
  return parseRefs(output);
}

async function ensureBackupRepo(backupOwner, backupToken, existingByName, source) {
  const destName = `${PREFIX}${source.name}`;
  if (destName.length > 100) throw new Error(`mirror name too long (${destName.length} chars)`);
  const desiredPrivate = Boolean(source.private);
  let repo = existingByName.get(destName.toLowerCase()) || null;
  let created = false;
  if (!repo) {
    repo = await api(backupToken, 'POST', '/user/repos', {
      name: destName,
      private: desiredPrivate,
      description: `Mirror of ${SOURCE_OWNER}/${source.private ? 'private repository' : source.name} (visibility preserved; Actions disabled).`,
      has_issues: false,
      has_wiki: false,
      has_projects: false,
      has_discussions: false,
      auto_init: false,
    });
    existingByName.set(destName.toLowerCase(), repo);
    created = true;
  } else if (Boolean(repo.private) !== desiredPrivate) {
    repo = await api(backupToken, 'PATCH', `/repos/${encodeURIComponent(backupOwner)}/${encodeURIComponent(destName)}`, {
      private: desiredPrivate,
    });
    existingByName.set(destName.toLowerCase(), repo);
    log(`${backupOwner}: visibility updated to ${desiredPrivate ? 'private' : 'public'} for ${source.private ? labelOf(source) : destName}`);
  }
  // Disable Actions before any content is pushed, and keep it disabled on
  // every run so a mirrored workflow can never execute in a backup account.
  // Check first so steady-state runs do not add unnecessary mutating calls.
  const permsPath = `/repos/${encodeURIComponent(backupOwner)}/${encodeURIComponent(destName)}/actions/permissions`;
  const perms = await api(backupToken, 'GET', permsPath);
  if (!perms || perms.enabled !== false) {
    await api(backupToken, 'PUT', permsPath, { enabled: false });
  }
  return { repo, created, destName };
}

async function mirrorRepo(source, backupState) {
  const label = labelOf(source);
  const destName = `${PREFIX}${source.name}`;
  const sourceRefs = await remoteRefs(SOURCE_OWNER, source.name, SOURCE_TOKEN);
  const mismatches = [];
  for (const backup of backupState) {
    const destRefs = await remoteRefs(backup.owner, destName, backup.token);
    if (!mapsEqual(sourceRefs, destRefs)) {
      mismatches.push({ ...backup, destRefs });
    }
  }
  if (mismatches.length === 0) {
    log(`${label}: all ${BACKUP_SPECS.length} backups already match source (${sourceRefs.size} refs)`);
    return { synced: false, pushedTo: 0 };
  }

  if (sourceRefs.size === 0) {
    // Source is empty; remove any stale refs left in the backup mirrors.
    for (const backup of mismatches) {
      if (backup.destRefs.size === 0) continue;
      const deleteRefspecs = [...backup.destRefs.keys()].map((ref) => `:${ref}`);
      await retryGit(`delete stale refs in ${label}`, () =>
        runGit(['push', '--force', repoUrl(backup.owner, destName), ...deleteRefspecs], backup.token),
      );
    }
    log(`${label}: source is empty; cleared stale refs in ${mismatches.length} backup(s)`);
    return { synced: true, pushedTo: mismatches.length };
  }

  const tempDir = fs.mkdtempSync(path.join(workRoot, 'clone-'));
  try {
    log(`${label}: cloning ${sourceRefs.size} refs to temporary mirror`);
    await retryGit(`clone ${label}`, () =>
      runGit(['clone', '--mirror', '--quiet', repoUrl(SOURCE_OWNER, source.name), tempDir], SOURCE_TOKEN),
    );
    // `git clone --mirror` also fetches GitHub's hidden refs/pull/* refs,
    // which a backup repository rejects ("deny updating a hidden ref"). Keep
    // only branches and tags so pushes mirror the actual repository content.
    const localRefs = runGit(['-C', tempDir, 'for-each-ref', '--format=%(refname)'], SOURCE_TOKEN)
      .split(/\r?\n/)
      .filter(Boolean);
    for (const ref of localRefs) {
      if (!ref.startsWith('refs/heads/') && !ref.startsWith('refs/tags/')) {
        runGit(['-C', tempDir, 'update-ref', '-d', ref], SOURCE_TOKEN);
      }
    }
    let pushed = 0;
    const mayBypassPushProtection = ALLOW_PUSH_PROTECTION_BYPASS && !source.private;
    for (const backup of mismatches) {
      log(`${label}: pushing to ${backup.owner}/${source.private ? destName.replace(source.name, label) : destName}`);
      if (!mayBypassPushProtection) {
        await retryGit(`push ${label} -> ${backup.owner}`, () =>
          runGit(['-C', tempDir, 'push', '--mirror', '--force', '--quiet', repoUrl(backup.owner, destName)], backup.token),
        );
      } else {
        let pushedThis = false;
        for (let attempt = 1; attempt <= 8 && !pushedThis; attempt += 1) {
          try {
            await runGit(
              ['-C', tempDir, 'push', '--mirror', '--force', '--quiet', repoUrl(backup.owner, destName)],
              backup.token,
            );
            pushedThis = true;
          } catch (error) {
            const ids = [
              ...new Set(
                [...String(error?.gitOutput || '').matchAll(/unblock-secret\/([A-Za-z0-9]+)/g)].map((match) => match[1]),
              ),
            ];
            if (ids.length === 0) throw error;
            let created = 0;
            for (const placeholderId of ids) {
              try {
                await api(
                  backup.token,
                  'POST',
                  `/repos/${encodeURIComponent(backup.owner)}/${encodeURIComponent(destName)}/secret-scanning/push-protection-bypasses`,
                  { reason: 'will_fix_later', placeholder_id: placeholderId },
                );
                created += 1;
              } catch (bypassError) {
                log(
                  `${label}: push-protection bypass attempt failed in ${backup.owner} for ${destName}: ${sanitize(bypassError?.message || bypassError)}`,
                );
              }
            }
            if (created === 0) throw error;
            log(`${label}: created ${created} push-protection bypass(es) in ${backup.owner}; retrying push`);
            await sleep(2000);
          }
        }
        if (!pushedThis) throw new Error(`push ${label} -> ${backup.owner} did not succeed after push-protection bypass attempts`);
      }
      pushed += 1;
    }
    return { synced: true, pushedTo: pushed };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function main() {
  if (!SOURCE_TOKEN) throw new Error('SOURCE_TOKEN is missing');
  if (!BACKUP_SPECS.length) throw new Error('MIRROR_BACKUPS is empty');
  for (const backup of BACKUP_SPECS) {
    backup.token = (process.env[backup.envName] || '').trim();
    if (!backup.token) throw new Error(`Missing token env ${backup.envName} for ${backup.owner}`);
  }

  // After a secondary rate limit, skip scheduled runs until the cooldown
  // expires instead of retrying and extending GitHub's abuse block.
  const backoffUntil = readBackoffUntil();
  if (backoffUntil > Date.now()) {
    if (!DRAIN_MODE) {
      log(`GitHub rate-limit cooldown active until ${new Date(backoffUntil).toISOString()}; skipping this run`);
      return;
    }
    const delay = backoffUntil - Date.now() + 2000;
    log(`GitHub rate-limit cooldown active until ${new Date(backoffUntil).toISOString()}; waiting ${Math.ceil(delay / 1000)}s`);
    await sleep(delay);
  }

  let sourceRepos = await listSourceRepos();
  log(`source ${SOURCE_OWNER}: ${sourceRepos.length} repositories`);
  let selected = sourceRepos.map((repo) => ({
    name: repo.name,
    private: Boolean(repo.private),
    fork: Boolean(repo.fork),
    archived: Boolean(repo.archived),
    defaultBranch: repo.default_branch || null,
    pushedAt: repo.pushed_at || null,
    sizeKb: Number(repo.size || 0),
  }));
  if (ONLY_REPO) selected = selected.filter((repo) => repo.name === ONLY_REPO);
  if (SKIP_FORKS) selected = selected.filter((repo) => !repo.fork);
  if (SKIP_ARCHIVED) selected = selected.filter((repo) => !repo.archived);
  selected.sort((a, b) => a.name.localeCompare(b.name));
  if (!selected.length) throw new Error(`no repositories matched${ONLY_REPO ? ` only=${ONLY_REPO}` : ''}`);
  const privateCount = selected.filter((repo) => repo.private).length;
  log(
    `selected ${selected.length} repositories (${privateCount} private, ${selected.length - privateCount} public) -> ${BACKUP_SPECS.map((b) => b.owner).join(', ')}`,
  );

  const backupState = [];
  for (const backup of BACKUP_SPECS) {
    const repos = await listBackupRepos(backup.owner, backup.token);
    const map = new Map();
    for (const repo of repos) map.set(repo.name.toLowerCase(), repo);
    backupState.push({ ...backup, repos: map });
    log(`backup ${backup.owner}: ${repos.length} owned repositories`);
  }

  let mirrored = 0;
  let pushedRepos = 0;
  let createdRepos = 0;
  let checkedOk = 0;
  let failed = 0;
  let stoppedForRateLimit = 0;
  for (const source of selected) {
    const label = labelOf(source);
    if (fatalRateLimit) {
      stoppedForRateLimit += 1;
      continue;
    }
    try {
      for (const backup of backupState) {
        const { created } = await ensureBackupRepo(backup.owner, backup.token, backup.repos, source);
        if (created) createdRepos += 1;
      }
      const result = await mirrorRepo(source, backupState);
      checkedOk += 1;
      if (result.synced) {
        mirrored += 1;
        if (result.pushedTo > 0) pushedRepos += 1;
      }
    } catch (error) {
      failed += 1;
      fail(source, error);
    }
  }
  log(
    `done: mirrored=${mirrored} pushed=${pushedRepos} createdBackupRepos=${createdRepos} failed=${failed} deferred=${stoppedForRateLimit} ok=${checkedOk} total=${selected.length}`,
  );
  const fullScope = !ONLY_REPO && !SKIP_FORKS && !SKIP_ARCHIVED;
  if (fatalRateLimit) {
    const until = Date.now() + 60 * 60 * 1000;
    writeBackoffUntil(until);
    if (fullScope) {
      writeStatus(false, { ok: checkedOk, total: selected.length, failed, backoffUntil: until });
    }
    fail(null, fatalRateLimit);
    log(`cooldown: skipping runs until ${new Date(until).toISOString()}`);
    if (!DRAIN_MODE) process.exitCode = 1;
  } else if (failed > 0) {
    if (fullScope) {
      writeStatus(false, { ok: checkedOk, total: selected.length, failed, backoffUntil: 0 });
    }
    process.exitCode = 1;
  } else {
    fs.rmSync(BACKOFF_FILE, { force: true });
    if (fullScope) {
      const complete = checkedOk === selected.length;
      writeStatus(complete, { ok: checkedOk, total: selected.length, failed: 0, backoffUntil: 0 });
      if (DRAIN_MODE && complete) log('drain complete: all sources mirrored and verified');
    }
  }
}

main()
  .catch((error) => {
    fail(null, error);
    process.exitCode = 1;
  })
  .finally(() => {
    fs.rmSync(workRoot, { recursive: true, force: true });
  });
