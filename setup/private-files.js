const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const windows = process.platform === "win32";

function runPrivateFileScript(file, script) {
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  const powershell = path.join(systemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  // PowerShell needs normal Windows profile/temp paths for its first launch.
  // Pass only OS environment values, never setup or runtime credentials.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(SystemRoot|WINDIR|USERPROFILE|LOCALAPPDATA|APPDATA|HOME|TEMP|TMP|PATH|PATHEXT|COMSPEC|ProgramFiles|ProgramData|SystemDrive|HOMEDRIVE|HOMEPATH)$/i.test(key)));
  const result = spawnSync(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64")], {
    env: { ...env, SystemRoot: systemRoot, COREZA_SETUP_PRIVATE_TEMP: file },
    timeout: 60_000, windowsHide: true, stdio: "ignore",
  });
  if (result.error) {
    const reason = result.error.code === "ETIMEDOUT" ? "timed out" : "could not start";
    throw new Error("Windows private-file permission helper " + reason + ". Check Windows PowerShell availability and permissions.");
  }
  return result.status === 0;
}

function assertPrivateSetupFile(file, stat) {
  if (path.basename(file) === ".env.setup.local" && (!stat.isFile() || stat.nlink !== 1n)) {
    throw new Error("The setup credential file must be a regular file with no other hard links.");
  }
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

// Only the initial read of the retained setup file may repair permissions.
// All other credential reads and publication checks remain strict.
function repairPrivateSetupFile(file, stat, fd) {
  if (!stat.isFile() || stat.nlink !== 1n) {
    throw new Error("The setup credential file must be a regular file with no other hard links.");
  }
  try {
    assertPrivateSetupFile(file, stat);
    return;
  } catch (error) {
    if (path.basename(file) !== ".env.setup.local") throw error;
  }

  const fail = () => new Error("Could not restrict .env.setup.local to your account automatically. Verify its ownership and permissions, then rerun setup.");
  if (fd === undefined) throw fail();
  if (windows) {
    const repaired = runPrivateFileScript(file, `
      $ErrorActionPreference = 'Stop'
      $item = Get-Item -LiteralPath $env:COREZA_SETUP_PRIVATE_TEMP -Force
      if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { exit 1 }
      $sidType = [System.Security.Principal.SecurityIdentifier]
      $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
      # Operate on an open handle and deny deletion while changing the DACL.
      $rights = [System.Security.AccessControl.FileSystemRights]::Read -bor [System.Security.AccessControl.FileSystemRights]::ChangePermissions -bor [System.Security.AccessControl.FileSystemRights]::Synchronize
      $handle = [System.IO.FileStream]::new($item.FullName, [System.IO.FileMode]::Open, $rights, [System.IO.FileShare]::ReadWrite, 4096, [System.IO.FileOptions]::None)
      try {
        $old = $handle.GetAccessControl()
        if ($old.GetOwner($sidType).Value -ne $sid.Value) { exit 1 }
        $acl = [System.Security.AccessControl.FileSecurity]::new()
        $acl.SetAccessRuleProtection($true, $false)
        $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
        # Mark the access section modified on the original descriptor so
        # SetAccessControl replaces the existing explicit and inherited rules.
        $old.SetSecurityDescriptorBinaryForm($acl.GetSecurityDescriptorBinaryForm(), [System.Security.AccessControl.AccessControlSections]::Access)
        $old.SetAccessRuleProtection($true, $false)
        $handle.SetAccessControl($old)
      } finally { $handle.Dispose() }
    `);
    if (!repaired) throw fail();
  } else {
    if (stat.uid !== BigInt(process.getuid())) throw fail();
    try { fs.fchmodSync(fd, 0o600); } catch { throw fail(); }
  }
  const updated = fs.fstatSync(fd, { bigint: true });
  const named = fs.lstatSync(file, { bigint: true });
  if (!named.isFile() || named.ino !== updated.ino ||
      (named.dev !== updated.dev && !(windows && named.dev === 0n)) ||
      updated.ino !== stat.ino || updated.dev !== stat.dev ||
      updated.nlink !== 1n || named.nlink !== 1n ||
      updated.mtimeNs !== stat.mtimeNs || updated.size !== stat.size) throw fail();
  assertPrivateSetupFile(file, updated);
  console.log("Restricted existing .env.setup.local to the current account.");
  return updated;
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
      exit 0
    `);
    if (!created) throw new Error("Could not create a private setup directory with the required Windows permissions.");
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

function readFileSnapshot(file, beforeRead, maxBytes) {
  let fd;
  try {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile()) throw new Error("Setup environment files must be regular files.");
    const nonblocking = maxBytes === undefined ? 0 : fs.constants.O_NONBLOCK ?? 0;
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | nonblocking);
    let opened = fs.fstatSync(fd, { bigint: true });
    // Windows lstat may report an unknown device (0) while fstat reports
    // the real volume ID. Still require the same inode and a regular file.
    const deviceMismatch = stat.dev !== opened.dev && !(windows && stat.dev === 0n);
    if (!opened.isFile() || deviceMismatch || stat.ino !== opened.ino) {
      throw new Error("A setup file changed while it was being opened.");
    }
    const checked = beforeRead?.(file, opened, fd);
    if (checked && typeof checked.isFile === "function") opened = checked;
    if (maxBytes !== undefined) {
      const bytes = Buffer.alloc(maxBytes + 1);
      let length = 0;
      while (length < bytes.length) {
        const count = fs.readSync(fd, bytes, length, bytes.length - length, null);
        if (!count) break;
        length += count;
      }
      if (length > maxBytes) throw new Error("Setup file exceeds its allowed size.");
      return { stat: opened, contents: bytes.toString("utf8", 0, length) };
    }
    return { stat: opened, contents: fs.readFileSync(fd, "utf8") };
  } catch (error) {
    if (error.code === "ENOENT" && fd === undefined) return { contents: "" };
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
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

module.exports = { openPrivateTemp, assertPrivateSetupFile, repairPrivateSetupFile, readFileSnapshot, syncParentDirectory, createPrivateDirectory, assertPrivateDirectory };
