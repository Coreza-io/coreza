const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const windows = process.platform === "win32";

function runPrivateFileScript(file, script) {
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  const powershell = path.join(systemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  return spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64")], {
    env: { SystemRoot: systemRoot, COREZA_SETUP_PRIVATE_TEMP: file },
    timeout: 10_000, windowsHide: true, stdio: "ignore",
  }).status === 0;
}

function assertPrivateSetupFile(file, stat) {
  const isPrivate = windows ? runPrivateFileScript(file, `
    $ErrorActionPreference = 'Stop'
    $item = Get-Item -LiteralPath $env:COREZA_SETUP_PRIVATE_TEMP -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
    $sidType = [System.Security.Principal.SecurityIdentifier]
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = Get-Acl -LiteralPath $item.FullName
    if (!$acl.AreAccessRulesProtected -or $acl.GetOwner($sidType).Value -ne $sid.Value) { exit 1 }
    $rules = $acl.GetAccessRules($true, $true, $sidType)
    if ($rules | Where-Object { $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -ne $sid.Value }) { exit 1 }
    exit 0
  `) : stat.uid === BigInt(process.getuid()) && (stat.mode & 0o077n) === 0n;
  if (!isPrivate) {
    throw new Error(`Restrict ${path.basename(file)} to your account before rerunning setup.`);
  }
}

function assertPrivateDirectory(directory) {
  const stat = fs.lstatSync(directory, { bigint: true });
  if (!stat.isDirectory() || fs.realpathSync(directory) !== directory ||
      (!windows && (stat.mode & 0o777n) !== 0o700n)) {
    throw new Error("The Supabase CLI directory is not private.");
  }
  assertPrivateSetupFile(directory, stat);
}

function createPrivateDirectory(directory) {
  if (!windows) {
    fs.mkdirSync(directory, { mode: 0o700 });
    fs.chmodSync(directory, 0o700);
  } else {
    const created = runPrivateFileScript(directory, `
      $ErrorActionPreference = 'Stop'
      if (Test-Path -LiteralPath $env:COREZA_SETUP_PRIVATE_TEMP) { exit 1 }
      $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
      $acl = [System.Security.AccessControl.DirectorySecurity]::new()
      $acl.SetOwner($sid)
      $acl.SetAccessRuleProtection($true, $false)
      $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
      [void][System.IO.Directory]::CreateDirectory($env:COREZA_SETUP_PRIVATE_TEMP, $acl)
    `);
    if (!created) throw new Error("Could not create a private Supabase CLI directory.");
  }
  assertPrivateDirectory(directory);
}

function openPrivateTemp(file) {
  if (fs.existsSync(file)) {
    throw new Error("A private setup staging file already exists. If setup was interrupted, remove it after all setup instances have stopped.");
  }
  if (process.platform !== "win32") return fs.openSync(file, "wx", 0o600);

  // Windows ignores the POSIX mode passed to open. Apply the DACL at creation.
  const script = `
    $ErrorActionPreference = 'Stop'
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = [System.Security.AccessControl.FileSecurity]::new()
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
    $file = [System.IO.FileStream]::new($env:COREZA_SETUP_PRIVATE_TEMP, 'CreateNew', 'Write', 'None', 4096, 'None', $acl)
    $file.Dispose()
  `;
  if (!runPrivateFileScript(file, script)) throw new Error("Could not create a private setup staging file. Check permissions and whether another setup is running.");
  try {
    return fs.openSync(file, "r+");
  } catch (error) {
    fs.unlinkSync(file);
    throw error;
  }
}

function syncParentDirectory(file) {
  // Windows does not expose directory fsync through Node.
  if (windows) return;
  const fd = fs.openSync(path.dirname(file), "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { openPrivateTemp, assertPrivateSetupFile, syncParentDirectory, createPrivateDirectory, assertPrivateDirectory };
