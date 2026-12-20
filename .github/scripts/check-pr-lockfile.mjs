#!/usr/bin/env node
/**
 * check-pr-lockfile.mjs
 * Advisory check that lock content was not edited by hand. `pr-trusted.yml` enforces the
 * same rule with `lockfile-trust.mjs`, which also verifies Dependabot commit signatures.
 * Export: checkLockfile(files, prAuthor, prBranch) → { passed, failures }
 */
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DEPENDABOT_LOGIN, EMPTY_PATCH_SHA256, LOCKFILES, REFRESH_BRANCH, REFRESH_PR_AUTHOR, REPORT_LOCK_FILES } from './lockfile-trust.mjs';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * The proof a pull request would commit, and whether it re-pins the lock the repository
 * already committed. A proof that names exactly that lock, with no correction, changes no
 * lock content: a paid evaluation still installs the committed lock.
 */
export async function readPullRequestProofPin(fetchFromGitHub, token, repository, headSha, baseSha) {
  const read = async (sha, path) => {
    const file = await fetchFromGitHub(`/repos/${repository}/contents/${path}?ref=${sha}`, token);
    if (typeof file?.content !== 'string') throw new Error(`missing ${path}`);
    return Buffer.from(file.content, 'base64');
  };
  const [policyBytes, headLock, baseLock] = await Promise.all([
    read(headSha, 'tests/runner-e2e/report-lock.json'),
    read(headSha, 'pnpm-lock.yaml'),
    read(baseSha, 'pnpm-lock.yaml'),
  ]);
  const policy = JSON.parse(policyBytes.toString('utf8'));
  const lockSha256 = sha256(headLock);
  return {
    lockSha256,
    allowed: sha256(baseLock) === lockSha256
      && policy.inputSha256 === lockSha256 && policy.outputSha256 === lockSha256
      && policy.patchSha256 === EMPTY_PATCH_SHA256,
  };
}

export function checkLockfile(files, prAuthor, prBranch, proofPin = null) {
  const changed = files.map(f => f.filename);
  const lockfilesChanged = changed.filter(f => LOCKFILES.includes(f));
  const proofChanged = changed.filter(f => REPORT_LOCK_FILES.includes(f));
  if (lockfilesChanged.length === 0 && proofChanged.length === 0) return { passed: true, failures: [] };

  if (prAuthor === REFRESH_PR_AUTHOR && prBranch === REFRESH_BRANCH) return { passed: true, failures: [] };
  if (prAuthor === DEPENDABOT_LOGIN && proofChanged.length === 0) return { passed: true, failures: [] };
  // A proof that re-pins the unchanged committed lock introduces no lock content.
  if (lockfilesChanged.length === 0 && proofChanged.length > 0 && proofPin?.allowed) {
    return { passed: true, failures: [] };
  }

  const edited = [...lockfilesChanged, ...proofChanged].map(f => `\`${f}\``).join(', ');
  return {
    passed: false,
    failures: [
      `You have changes to ${edited} — \`pr.yml\` will hard-fail this PR because only the lockfile refresh workflow and Dependabot may change lock content. ` +
      'To fix: run `pnpm install` locally, exclude the lockfile from your commit, push again. ' +
      'The refresh bot regenerates every managed lockfile after your PR merges.',
    ],
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = JSON.parse(process.env.PR_FILES ?? '[]');
  const result = checkLockfile(files, process.env.PR_AUTHOR ?? '', process.env.PR_BRANCH ?? '');
  console.log(JSON.stringify(result));
  process.exit(result.passed ? 0 : 1);
}
