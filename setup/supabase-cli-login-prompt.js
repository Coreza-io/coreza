// The CLI 3.0.0 prints this URL and prompt in text mode. Never relay raw PTY
// output to the wizard: it can contain an echoed verification code or secrets.
const UUID = "[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}";
const tokenPattern = new RegExp("^Coreza-" + UUID + "$");
const loginPattern = new RegExp("https://supabase\\.com/dashboard/cli/login\\?session_id=(" + UUID + ")&token_name=(Coreza-" + UUID + ")&public_key=(04[a-f0-9]{128})(?![a-f0-9])", "i");
const promptText = "Enter your verification code:";
const MAX_OUTPUT = 16 * 1024;
function createLoginPromptParser(tokenName) {
  if (!tokenPattern.test(tokenName)) throw new Error("Invalid setup token name.");
  let tail = "";
  let url;
  let attempt = 0;
  let waiting = false;
  return {
    feed(chunk) {
      tail = (tail + chunk).slice(-MAX_OUTPUT);
      // Clack and ConPTY can surround text with ANSI styling and cursor controls.
      const text = tail.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
      if (!url) {
        const match = loginPattern.exec(text);
        if (match && match[2] === tokenName) {
          const candidate = new URL(match[0]);
          if (candidate.origin === "https://supabase.com" &&
              candidate.pathname === "/dashboard/cli/login" &&
              candidate.searchParams.get("token_name") === tokenName) url = candidate.href;
        }
      }
      if (!url || waiting || attempt >= 3) return undefined;
      // After entry, only a real CLI retry marker may open the next prompt.
      const retry = attempt === 0 ? 0 : text.lastIndexOf("Retry (" + attempt + "/2):");
      if (retry < 0 || !text.slice(retry).includes(promptText)) return undefined;
      waiting = true;
      return { url, attempt: attempt + 1 };
    },
    submitted() { attempt++; waiting = false; tail = ""; },
    clear() { tail = ""; url = undefined; waiting = false; },
  };
}
// Restrict terminal input to printable verification-code characters; never
// permit terminal controls, newlines, shell commands, or pasted PATs.
function validVerificationCode(value) {
  return typeof value === "string" && value.length <= 64 && /^ *[a-zA-Z0-9]{1,32} *$/.test(value) && !/[\r\n]/.test(value);
}
module.exports = { createLoginPromptParser, validVerificationCode };
