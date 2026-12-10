import { execFile } from "node:child_process";
import { lstat, opendir, realpath } from "node:fs/promises";
import { win32 } from "node:path";
import { promisify } from "node:util";
import { HistoryAdmissionError } from "./HistoryAdmissionError";

export const WINDOWS_HISTORY_DATABASE = "history.sqlite";
export const WINDOWS_HISTORY_FILES = ["", "-wal", "-shm", "-journal"].map(suffix => WINDOWS_HISTORY_DATABASE + suffix);

// This startup-only probe uses the OS security descriptor for the spool and its files.
// The path is a literal environment value and never becomes part of the script.
// TrustedInstaller's well-known service SID must match the Windows system-directory owner.
const securityChecks = String.raw`
$ErrorActionPreference = 'Stop'
function Assert-Drive($item) {
  $drive = [IO.DriveInfo]::new($item.Root.FullName)
  if ($drive.DriveType -ne 'Fixed' -or $drive.DriveFormat -ne 'NTFS') { exit 2 }
}
$trusted = @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value, 'S-1-5-18', 'S-1-5-32-544',
  'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
$sid = [Security.Principal.SecurityIdentifier]
$replacement = [Security.AccessControl.FileSystemRights]'Delete, DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership, WriteAttributes'
function Assert-Safe($item, [bool]$private) {
  $blockedAttributes = [IO.FileAttributes]'ReparsePoint'
  if ($private) { $blockedAttributes = $blockedAttributes -bor [IO.FileAttributes]'Compressed, SparseFile' }
  if ($item.Attributes -band $blockedAttributes) { exit 3 }
  $acl = Get-Acl -LiteralPath $item.FullName
  if ($trusted -notcontains ($acl.GetOwner($sid).Value)) { exit 3 }
  foreach ($rule in $acl.GetAccessRules($true, $true, $sid)) {
    if ($rule.AccessControlType -ne 'Allow' -or $trusted -contains $rule.IdentityReference.Value) { continue }
    if ($private -or (($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -eq 0 -and
        ($rule.FileSystemRights -band $replacement))) { exit 3 }
  }
}
`;
const probe = securityChecks + String.raw`
$root = Get-Item -LiteralPath $env:COREZA_HISTORY_PROBE_DIRECTORY -Force
Assert-Drive $root
Assert-Safe $root $true
$identity = [Security.Principal.WindowsIdentity]::GetCurrent().User
$inheritedByFiles = [Security.AccessControl.InheritanceFlags]::ObjectInherit
$canWrite = [Security.AccessControl.FileSystemRights]::Modify
$grant = (Get-Acl -LiteralPath $root.FullName).GetAccessRules($true, $true, $sid) | Where-Object {
  $_.IdentityReference -eq $identity -and $_.AccessControlType -eq 'Allow' -and
  ($_.InheritanceFlags -band $inheritedByFiles) -and
  ($_.PropagationFlags -band [Security.AccessControl.PropagationFlags]::NoPropagateInherit) -eq 0 -and
  ($_.FileSystemRights -band $canWrite) -eq $canWrite
}
if (!$grant) { exit 3 }
for ($parent = $root.Parent; $null -ne $parent; $parent = $parent.Parent) { Assert-Safe $parent $false }
Get-ChildItem -LiteralPath $root.FullName -Force | ForEach-Object { Assert-Safe $_ $true }
`;

const checkParent = securityChecks + String.raw`
$directory = [IO.DirectoryInfo]::new($env:COREZA_HISTORY_PROBE_DIRECTORY)
$parent = Get-Item -LiteralPath $directory.Parent.FullName -Force
Assert-Drive $parent
for (; $null -ne $parent; $parent = $parent.Parent) { Assert-Safe $parent $false }
if (Test-Path -LiteralPath $directory.FullName) { exit 3 }
`;
const create = checkParent + String.raw`
$acl = [Security.AccessControl.DirectorySecurity]::new()
$identity = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl.SetOwner($identity)
$acl.SetAccessRuleProtection($true, $false)
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
  $identity, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
$directory.Create($acl)
`;

const unsafe = () => new HistoryAdmissionError("HISTORY_SPOOL_UNSAFE_PATH",
  "Use a private Windows journal directory owned by the backend account, with trusted permissions and no junctions or links.");

export async function checkWindowsHistoryParent(directory: string, provision = false): Promise<void> {
  if (process.platform !== "win32" || !/^[a-z]:[\\/]/i.test(directory) || win32.resolve(directory) !== directory) {
    throw unsafe();
  }
  const parent = win32.dirname(directory);
  const canonical = await realpath(parent).catch(() => { throw unsafe(); });
  if (win32.resolve(canonical).toLowerCase() !== parent.toLowerCase()) throw unsafe();
  await runProbe(provision ? create : checkParent, directory);
}

export async function checkWindowsHistoryDirectory(directory: string): Promise<string> {
  if (process.platform !== "win32" || !/^[a-z]:[\\/]/i.test(directory)) {
    throw new HistoryAdmissionError("HISTORY_SPOOL_INVALID_CONFIG", "Use an absolute drive path for the Windows journal spool.");
  }
  const canonical = await realpath(directory).catch(() => { throw unsafe(); });
  if (win32.resolve(directory).toLowerCase() !== win32.resolve(canonical).toLowerCase()) throw unsafe();
  let main = false;
  let sidecar = false;
  for await (const entry of await opendir(canonical).catch(() => { throw unsafe(); })) {
    const name = entry.name.toLowerCase();
    if (!WINDOWS_HISTORY_FILES.includes(name)) {
      throw new HistoryAdmissionError("HISTORY_SPOOL_ID_MISMATCH", "Use a separate directory for the Windows SQLite journal.");
    }
    const stat = await lstat(win32.join(canonical, entry.name)).catch(() => { throw unsafe(); });
    if (!entry.isFile() || !stat.isFile() || stat.nlink !== 1) throw unsafe();
    if (name === WINDOWS_HISTORY_DATABASE) main = true;
    else sidecar = true;
  }
  if (sidecar && !main) {
    throw new HistoryAdmissionError("HISTORY_SPOOL_CORRUPT", "The SQLite journal has sidecar files without its main database.");
  }
  await runProbe(probe, canonical);
  return canonical;
}

async function runProbe(script: string, directory: string): Promise<void> {
  const powershell = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  await promisify(execFile)(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64")], {
    windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024,
    env: { SystemRoot: process.env.SystemRoot ?? "C:\\Windows", COREZA_HISTORY_PROBE_DIRECTORY: directory },
  }).catch(error => {
    if (error.code === 2) {
      throw new HistoryAdmissionError("HISTORY_FILESYSTEM_UNSUPPORTED", "Use a local fixed NTFS drive for the Windows journal.");
    }
    throw unsafe();
  });
}
