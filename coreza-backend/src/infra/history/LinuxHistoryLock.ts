import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { open, statfs } from "node:fs/promises";
import { join } from "node:path";
import { HistoryAdmissionError } from "./HistoryAdmissionError";

// Linux ext2/3/4, XFS and Btrfs on a local persistent volume.
const LOCAL_FILESYSTEMS = new Set([0xef53, 0x58465342, 0x9123683e]);

export async function checkLinuxHistoryFilesystem(directory: string): Promise<void> {
  const fsType = (await statfs(directory)).type >>> 0;
  if (process.platform !== "linux" || !LOCAL_FILESYSTEMS.has(fsType)) {
    throw new HistoryAdmissionError("HISTORY_FILESYSTEM_UNSUPPORTED", "Use a local Linux journal volume formatted as ext2/3/4, XFS, or Btrfs.");
  }
}

export async function lockHistoryDirectory(owner: string) {
  const lock = await open(join(owner, "lock"), constants.O_RDWR | constants.O_CREAT
    | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = await lock.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
      throw new HistoryAdmissionError("HISTORY_SPOOL_UNSAFE_PATH", "The journal lock must be a private file owned by the backend user.");
    }
    // File descriptor 3 shares Node's open file description. Closing the helper's
    // copy leaves the lock held until Node closes its copy or the process exits.
    await new Promise<void>((resolve, reject) => {
      const child = spawn("/usr/bin/flock", ["--nonblock", "--conflict-exit-code", "75", "--exclusive", "3"], {
        stdio: ["ignore", "ignore", "ignore", lock.fd],
      });
      const unavailable = new HistoryAdmissionError("HISTORY_BACKEND_UNAVAILABLE", "The journal lock could not start. Check that util-linux flock is installed.");
      child.once("error", () => reject(unavailable));
      child.once("close", code => {
        if (code === 0) resolve();
        else if (code === 75) reject(new HistoryAdmissionError("HISTORY_SPOOL_LOCKED", "Another backend holds the journal spool lock.", 409));
        else reject(unavailable);
      });
    });
    return lock;
  } catch (error) {
    await lock.close();
    throw error;
  }
}
