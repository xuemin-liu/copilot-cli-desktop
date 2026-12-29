import { execFile } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const protectedRoots = new Map<string, Promise<void>>()

/**
 * The only documented caller of a session's helper and `control.json` is that session's own shell,
 * running as the signed-in user; the desktop writes the state itself and launches nothing as another
 * account. The folder that holds the bearer tokens therefore stops inheriting profile access, which on
 * a machine with a sandbox account group can include read access, and grants the owner, SYSTEM and
 * Administrators only. Existing installations are repaired on every start because earlier releases
 * applied POSIX modes, which Windows ignores.
 */
export function protectBrowserSessionsRoot(root: string): Promise<void> {
  if (process.platform !== 'win32') return mkdir(root, { recursive: true, mode: 0o700 }).then(() => undefined)
  const existing = protectedRoots.get(root)
  if (existing) return existing
  const protection = (async () => {
    await mkdir(root, { recursive: true, mode: 0o700 })
    // Only .NET types, because the Security module that owns Get-Acl and Set-Acl does not always
    // autoload in the console hosts this runs under. SIDs, not account names, so no name lookup.
    // The path arrives in the environment so no character in it, such as a typographic apostrophe
    // that PowerShell also reads as a quote, can end the script early.
    const script = [
      '$root = $env:COPILOT_DESKTOP_BROWSER_ROOT',
      '$acl = [System.Security.AccessControl.DirectorySecurity]::new()',
      '$acl.SetAccessRuleProtection($true, $false)',
      '$inherit = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit',
      `$sids = @([System.Security.Principal.WindowsIdentity]::GetCurrent().User,`,
      `  [System.Security.Principal.SecurityIdentifier]::new('S-1-5-18'),`,
      `  [System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))`,
      'foreach ($sid in $sids) {',
      '  $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid,',
      '    [System.Security.AccessControl.FileSystemRights]::FullControl, $inherit,',
      '    [System.Security.AccessControl.PropagationFlags]::None,',
      '    [System.Security.AccessControl.AccessControlType]::Allow))',
      '}',
      '[System.IO.DirectoryInfo]::new($root).SetAccessControl($acl)',
    ].join('\n')
    await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout: 60000, env: { ...process.env, COPILOT_DESKTOP_BROWSER_ROOT: root } })
  })()
  protectedRoots.set(root, protection)
  void protection.catch(() => { if (protectedRoots.get(root) === protection) protectedRoots.delete(root) })
  return protection
}
