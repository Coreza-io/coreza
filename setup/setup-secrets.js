const readline = require("node:readline");
const { Writable } = require("node:stream");

let prompt;
let hidden = false;

function question(label, secret = false) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return Promise.reject(new Error(`Missing setup input for "${label.trim()}". Supply the required values through the environment or .env.setup.local.`));
  }

  if (!prompt) {
    const output = new Writable({
      write(chunk, encoding, done) {
        if (hidden) done();
        else process.stdout.write(chunk, encoding, done);
      },
    });
    prompt = readline.createInterface({ input: process.stdin, output, terminal: true });
  }

  return new Promise((resolve, reject) => {
    const onClose = () => finish(() => reject(new Error("Setup input was cancelled.")));
    const finish = (complete) => {
      prompt.removeListener("close", onClose);
      if (secret) {
        hidden = false;
        process.stdout.write("\n");
      }
      complete();
    };

    if (secret) {
      process.stdout.write(label);
      hidden = true;
    }
    prompt.once("close", onClose);
    prompt.question(secret ? "" : label, (answer) => finish(() => resolve(answer)));
  });
}

function closeQuestions() {
  prompt?.close();
  prompt = undefined;
}

function environmentWithoutSupabaseSetupSecrets(env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) =>
    !/^(?:VITE_)?(?:SUPABASE_(?:ACCESS_TOKEN|DB_PASSWORD|OAUTH_.*|SETUP_AUTH_MODE)|COREZA_(?:OAUTH_SESSION_KEY|ENCRYPTION_KEY))$/i.test(key)));
}

module.exports = { question, closeQuestions, environmentWithoutSupabaseSetupSecrets };
