import * as vscode from 'vscode';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as path from 'path';

const execFileAsync = promisify(execFile);

interface GitInfo {
  owner: string;
  repo: string;
  sha: string;
  branch: string;
  prefix: string;
  sshRemote: boolean;
}

const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown', '.mdown', '.mkd', '.mdx']);

let log: vscode.LogOutputChannel | undefined;

async function execGit(
  cwd: string,
  args: string[],
  options: { input?: string; timeout?: number } = {}
): Promise<string> {
  const promise = execFileAsync('git', args, {
    cwd,
    timeout: options.timeout ?? 4000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  });
  if (options.input !== undefined) promise.child.stdin?.end(options.input);
  const { stdout } = await promise;
  return stdout.trim();
}

async function runGit(
  cwd: string,
  args: string[],
  options: { input?: string; timeout?: number } = {}
): Promise<string> {
  try {
    return await execGit(cwd, args, options);
  } catch {
    return '';
  }
}

function describeGitError(err: unknown): string {
  const e = err as { killed?: boolean; stderr?: string; message?: string };
  if (e.killed) return 'timed out (git may be waiting for credentials or SSH confirmation)';
  return (e.stderr || e.message || String(err)).trim().replace(/:\/\/[^/@\s]+@/g, '://***@');
}

function parseGitHubRemote(url: string): { owner: string; repo: string } | null {
  // Supports:
  // git@github.com:owner/repo.git
  // https://github.com/owner/repo.git
  // https://user:token@github.com/owner/repo.git
  // ssh://git@github.com[:port]/owner/repo.git
  const cleaned = url.trim().replace(/\/+$/, '').replace(/\.git$/, '');

  const match = cleaned.match(
    /^(?:https?:\/\/(?:[^@\/]+@)?|ssh:\/\/git@|git@)github\.com(?::\d+)?[:\/]([^\/]+)\/([^\/]+)$/i
  );
  return match ? { owner: match[1], repo: match[2] } : null;
}

async function getGitInfo(filePath: string): Promise<GitInfo | null> {
  const dir = path.dirname(filePath);

  // HEAD is read on every call so the link always reflects the current commit/branch.
  const [remoteUrl, prefix, sha, branch] = await Promise.all([
    runGit(dir, ['config', '--get', 'remote.origin.url']),
    runGit(dir, ['rev-parse', '--show-prefix']),
    runGit(dir, ['rev-parse', 'HEAD']),
    runGit(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])
  ]);

  if (!/^[0-9a-f]{40,64}$/i.test(sha)) return null;

  const parsed = parseGitHubRemote(remoteUrl);
  if (!parsed) return null;

  return {
    ...parsed,
    sha,
    branch: branch && branch !== 'HEAD' ? branch : sha,
    prefix,
    sshRemote: !/^https?:\/\//i.test(remoteUrl.trim())
  };
}

// Reflects the state of the last fetch/push: no network access.
async function checkLocalRefs(dir: string, name: string, git: GitInfo, useSha: boolean): Promise<string | null> {
  if (useSha) {
    const pushedRef = await runGit(dir, [
      'for-each-ref', '--count=1', '--contains', git.sha, '--format=%(refname)', 'refs/remotes/origin'
    ]);
    return pushedRef ? null : 'the current commit has not been pushed to origin';
  }

  const remoteRef = `refs/remotes/origin/${git.branch}`;
  if (!(await runGit(dir, ['rev-parse', '--verify', '--quiet', remoteRef]))) {
    return `branch "${git.branch}" has not been pushed to origin`;
  }
  if (!(await runGit(dir, ['ls-tree', '--name-only', remoteRef, '--', name]))) {
    return `the file does not exist on origin/${git.branch} yet`;
  }
  return null;
}

async function lsRemoteHeads(dir: string, remote: string): Promise<string | null> {
  try {
    return await execGit(dir, ['ls-remote', '--heads', remote], { timeout: 8000 });
  } catch (err) {
    log?.warn(`git ls-remote ${remote} failed in ${dir}: ${describeGitError(err)}`);
    return null;
  }
}

// Asks origin for its current branch tips (no fetch, local refs untouched). Returns null if origin can't be reached.
async function listRemoteHeads(dir: string, git: GitInfo): Promise<Map<string, string> | null> {
  let output = await lsRemoteHeads(dir, 'origin');
  // Editors often can't use SSH keys (no ssh-agent in their environment, or a passphrase with no way to ask for it);
  // over HTTPS public repos need no credentials and private ones can still use git's credential helper.
  if (output === null && git.sshRemote) {
    const httpsUrl = `https://github.com/${git.owner}/${git.repo}.git`;
    output = await lsRemoteHeads(dir, httpsUrl);
    if (output !== null) log?.info(`verified via ${httpsUrl} instead of the SSH remote`);
  }
  if (output === null) return null;

  const heads = new Map<string, string>();
  for (const line of output.split('\n')) {
    const [sha, ref] = line.split('\t');
    if (sha && ref?.startsWith('refs/heads/')) heads.set(ref.slice('refs/heads/'.length), sha);
  }
  return heads;
}

// Returns undefined when the answer can't be determined, e.g. tips not fetched locally.
async function checkRemote(
  dir: string,
  name: string,
  git: GitInfo,
  useSha: boolean,
  heads: Map<string, string>
): Promise<string | null | undefined> {
  if (!useSha) {
    const tip = heads.get(git.branch);
    if (!tip) return `branch "${git.branch}" does not exist on origin`;
    // Tip not fetched locally: the branch exists, but its files can't be inspected.
    if (!(await runGit(dir, ['rev-parse', '--verify', '--quiet', `${tip}^{commit}`]))) return null;
    return (await runGit(dir, ['ls-tree', '--name-only', tip, '--', name]))
      ? null
      : `the file does not exist on origin/${git.branch}`;
  }

  const tips = [...new Set(heads.values())];
  const batch = await runGit(dir, ['cat-file', '--batch-check'], { input: tips.join('\n') + '\n' });
  const knownTips = batch.split('\n').filter((l) => l && !l.endsWith(' missing')).map((l) => l.split(' ')[0]);

  if (knownTips.length > 0) {
    // Prints the SHA only if it is not reachable from any known origin tip.
    const unreachable = await runGit(dir, ['rev-list', '-n', '1', git.sha, '--stdin'], {
      input: knownTips.map((t) => `^${t}`).join('\n') + '\n'
    });
    if (!unreachable) return null;
  }

  // Tips missing locally might contain the commit: only conclusive when every tip is known.
  return knownTips.length === tips.length ? 'the current commit is not on any branch of origin' : undefined;
}

async function findLinkProblem(filePath: string, git: GitInfo, useSha: boolean): Promise<string | null> {
  const dir = path.dirname(filePath);
  const name = path.basename(filePath);

  if (useSha && !(await runGit(dir, ['ls-tree', '--name-only', 'HEAD', '--', name]))) {
    return 'the file is not committed yet';
  }

  const verifyRemote = vscode.workspace.getConfiguration('githubPermalink').get<boolean>('verifyRemote', false);
  const heads = verifyRemote ? await listRemoteHeads(dir, git) : null;
  const remoteProblem = heads ? await checkRemote(dir, name, git, useSha, heads) : undefined;
  const problem = remoteProblem !== undefined ? remoteProblem : await checkLocalRefs(dir, name, git, useSha);
  if (problem) return problem;

  if (await runGit(dir, ['status', '--porcelain', '--', name])) {
    return 'the file has uncommitted changes, so line numbers may not match';
  }

  // Local remote-tracking refs survive branch deletions on origin until a pruning fetch, so they can't confirm the link.
  if (verifyRemote && !heads) {
    return 'could not reach origin to verify it, and local refs may be outdated (see the "GitHub Permalink" output)';
  }

  return null;
}

function encodePath(p: string): string {
  return p.split('/').map(encodeURIComponent).join('/');
}

function getLineFragment(editor: vscode.TextEditor | undefined): string {
  if (!editor) return '';

  const sel = editor.selection;
  const start = sel.start.line + 1;
  // A selection ending at column 0 doesn't include that last line (e.g. full-line selections).
  const endLine = !sel.isEmpty && sel.end.character === 0 && sel.end.line > sel.start.line
    ? sel.end.line - 1
    : sel.end.line;
  const end = endLine + 1;

  return start === end ? `#L${start}` : `#L${start}-L${end}`;
}

function buildUrl(
  uri: vscode.Uri,
  git: GitInfo,
  editor: vscode.TextEditor | undefined,
  useSha: boolean
): string {
  // Using git's own prefix avoids wrong relative paths when the workspace is opened through a symlink.
  const relative = git.prefix + path.basename(uri.fsPath);
  const ref = useSha ? git.sha : git.branch;
  const lines = getLineFragment(editor);
  // GitHub renders Markdown by default; line anchors only work on the plain view.
  const query = lines && MARKDOWN_EXTENSIONS.has(path.extname(uri.fsPath).toLowerCase())
    ? '?plain=1'
    : '';

  return `https://github.com/${git.owner}/${git.repo}/blob/${encodePath(ref)}/${encodePath(relative)}${query}${lines}`;
}

async function handleCommand(useSha: boolean, uriArg?: vscode.Uri): Promise<void> {
  let uri = uriArg;
  let editor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;

  // Called from Explorer context menu
  if (uri && uri.scheme === 'file') {
    // Only use current editor if it's the same file (to preserve selection)
    if (!editor || editor.document.uri.fsPath !== uri.fsPath) {
      editor = undefined;
    }
  } else if (editor && !editor.document.isUntitled) {
    uri = editor.document.uri;
  }

  if (!uri) {
    vscode.window.showWarningMessage('No file selected.');
    return;
  }

  if (uri.scheme !== 'file') {
    vscode.window.showWarningMessage('Only local files are supported.');
    return;
  }

  const git = await getGitInfo(uri.fsPath);
  if (!git) {
    vscode.window.showErrorMessage('Not a GitHub repository (or git info unavailable).');
    return;
  }

  const [problem] = await Promise.all([
    findLinkProblem(uri.fsPath, git, useSha),
    vscode.env.clipboard.writeText(buildUrl(uri, git, editor, useSha))
  ]);

  const copied = useSha ? 'GitHub Permalink copied' : 'GitHub branch link copied';
  if (problem) {
    vscode.window.showWarningMessage(`${copied}, but it may not work on GitHub: ${problem}.`);
  } else {
    vscode.window.showInformationMessage(copied);
  }
}

export function activate(context: vscode.ExtensionContext): void {
  log = vscode.window.createOutputChannel('GitHub Permalink', { log: true });
  context.subscriptions.push(
    log,
    vscode.commands.registerCommand('githubPermalink.copyPermalink', (uri?: vscode.Uri) =>
      handleCommand(true, uri)
    ),
    vscode.commands.registerCommand('githubPermalink.copyBranchLink', (uri?: vscode.Uri) =>
      handleCommand(false, uri)
    )
  );
}

export function deactivate(): void {}
