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
  root: string;
}

const gitCache = new Map<string, { info: GitInfo; ts: number }>();
const CACHE_TTL = 30_000; // 30 seconds

async function runGit(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      timeout: 4000,
      maxBuffer: 512 * 1024,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
    });
    return stdout.trim();
  } catch {
    return '';
  }
}

function parseGitHubRemote(url: string): { owner: string; repo: string } | null {
  if (!url) return null;

  // Supports:
  // git@github.com:owner/repo.git
  // https://github.com/owner/repo.git
  // https://user:token@github.com/owner/repo.git
  // ssh://git@github.com/owner/repo.git
  const cleaned = url.trim().replace(/\.git$/, '');

  const https = cleaned.match(/https?:\/\/(?:[^@]+@)?github\.com\/([^\/]+)\/([^\/]+)/i);
  if (https) return { owner: https[1], repo: https[2] };

  const ssh = cleaned.match(/(?:git@|ssh:\/\/git@)github\.com[:\/]([^\/]+)\/([^\/]+)/i);
  if (ssh) return { owner: ssh[1], repo: ssh[2] };

  return null;
}

async function getGitInfo(filePath: string): Promise<GitInfo | null> {
  const dir = path.dirname(filePath);
  const cacheKey = dir;

  const cached = gitCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CACHE_TTL) {
    return cached.info;
  }

  const root = await runGit(dir, ['rev-parse', '--show-toplevel']);
  if (!root) return null;

  const remoteUrl = await runGit(root, ['config', '--get', 'remote.origin.url']);
  const parsed = parseGitHubRemote(remoteUrl);
  if (!parsed) return null;

  const [sha, branch] = await Promise.all([
    runGit(root, ['rev-parse', 'HEAD']),
    runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD'])
  ]);

  if (!sha || sha.length < 7) return null;

  const info: GitInfo = {
    owner: parsed.owner,
    repo: parsed.repo,
    sha,
    branch: branch && branch !== 'HEAD' ? branch : sha,
    root
  };

  gitCache.set(cacheKey, { info, ts: Date.now() });
  return info;
}

function toPosixRelative(filePath: string, root: string): string {
  const rel = path.relative(root, filePath);
  return rel.split(path.sep).join('/');
}

function getLineFragment(editor: vscode.TextEditor | undefined): string {
  if (!editor) return '';

  const sel = editor.selection;
  if (sel.isEmpty) {
    return `#L${sel.active.line + 1}`;
  }

  const start = sel.start.line + 1;
  const end = sel.end.line + 1;
  return start === end ? `#L${start}` : `#L${start}-L${end}`;
}

async function buildUrl(
  uri: vscode.Uri,
  editor: vscode.TextEditor | undefined,
  useSha: boolean
): Promise<string | null> {
  if (uri.scheme !== 'file') {
    vscode.window.showWarningMessage('Only local files are supported.');
    return null;
  }

  const git = await getGitInfo(uri.fsPath);
  if (!git) {
    vscode.window.showErrorMessage('Not a GitHub repository (or git info unavailable).');
    return null;
  }

  const relative = toPosixRelative(uri.fsPath, git.root);
  const ref = useSha ? git.sha : encodeURIComponent(git.branch);
  const lines = getLineFragment(editor);

  return `https://github.com/${git.owner}/${git.repo}/blob/${ref}/${relative}${lines}`;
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

  const url = await buildUrl(uri, editor, useSha);
  if (!url) return;

  await vscode.env.clipboard.writeText(url);
  vscode.window.showInformationMessage(
    useSha ? 'GitHub Permalink copied' : 'GitHub branch link copied'
  );
}

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('githubPermalink.copyPermalink', (uri?: vscode.Uri) =>
      handleCommand(true, uri)
    ),
    vscode.commands.registerCommand('githubPermalink.copyBranchLink', (uri?: vscode.Uri) =>
      handleCommand(false, uri)
    )
  );
}

export function deactivate(): void {
  gitCache.clear();
}
