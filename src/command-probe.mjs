import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { samePath } from './working-paths.mjs';

const run = promisify(execFile);

// Harness uses a Windows sandbox that may need to set the directory ACL
// and integrity label. This is only a warning: a pre-existing sandbox grant
// can work without those rights. Do not apply or revoke ACLs to test them.
const inspectAcl = [
  '$me = [Security.Principal.WindowsIdentity]::GetCurrent()',
  '$principal = [Security.Principal.WindowsPrincipal]::new($me)',
  '$acl = [IO.Directory]::GetAccessControl($PWD.ProviderPath)',
  '$allow = 0; $deny = 0',
  'foreach ($entry in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {',
  '  if ($entry.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) { continue }',
  '  if ($entry.IdentityReference -ne $me.User -and !$principal.IsInRole($entry.IdentityReference)) { continue }',
  '  if ($entry.AccessControlType -eq "Deny") { $deny = $deny -bor $entry.FileSystemRights }',
  '  else { $allow = $allow -bor $entry.FileSystemRights }',
  '}',
  '$need = [Security.AccessControl.FileSystemRights]"ChangePermissions,TakeOwnership"',
  'if (($deny -band $need) -or (($allow -band $need) -ne $need)) { "risk" } else { "ok" }',
].join('\n');

// A fixed command only. No user path, model input or project command is
// interpolated. Compare the shell's actual location with the approved path.
export async function probeCommand(workspace, { harness = false, signal } = {}) {
  if (process.platform !== 'win32') return;
  const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = [
    '$ErrorActionPreference = "Stop"',
    // Windows PowerShell 5 can treat [brackets] in its initial path as a
    // wildcard and move the provider to PSHOME. Use the OS path literally.
    'Set-Location -LiteralPath ([Environment]::CurrentDirectory)',
    '[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($PWD.ProviderPath))',
    ...(harness ? ['try {', inspectAcl, '} catch { "unknown" }'] : []),
  ].join('\n');
  let stdout;
  try {
    ({ stdout } = await run(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
      cwd: workspace, windowsHide: true, timeout: 12000, maxBuffer: 32768, signal,
    }));
  } catch {
    signal?.throwIfAborted();
    throw new Error('无法在工作目录启动 PowerShell，请检查目录和命令执行权限 · ' + workspace);
  }
  const [encoded, acl] = stdout.trim().split(/\s+/);
  const actual = Buffer.from(encoded, 'base64').toString('utf8');
  if (!path.isAbsolute(actual) || !samePath(actual, workspace)) {
    throw new Error('命令启动目录与已确认的工作目录不一致，已停止 · ' + workspace);
  }
  return acl;
}
