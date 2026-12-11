const net = require("node:net");
const path = require("node:path");

function servicePorts(root, allowMissingDotenv) {
  let readRuntimeEnv;
  try {
    ({ readRuntimeEnv } = require("./backendEnv"));
  } catch (error) {
    if (!(allowMissingDotenv && error.code === "MODULE_NOT_FOUND" && error.message.startsWith("Cannot find module 'dotenv'"))) throw error;
  }
  const services = [
    ["coreza-backend/.env", "PORT", 8000],
    ["coreza-backend/market-stream-service/.env", "MARKET_STREAM_PORT", 8090],
  ];
  return services.map(([file, key, fallback]) => {
    const values = readRuntimeEnv?.(path.join(root, file)).values ?? {};
    const port = Number(process.env[key] ?? values[key] ?? fallback);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid ${key} for the local service.`);
    return port;
  });
}

function occupied(host, port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    socket.setTimeout(1000, () => socket.destroy(new Error("Local port check timed out.")));
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", error => {
      if (["ECONNREFUSED", "EADDRNOTAVAIL", "EAFNOSUPPORT", "ENETUNREACH"].includes(error.code)) resolve(false);
      else reject(new Error(`Could not verify local port ${port}. Stop the Coreza services before continuing.`));
    });
  });
}

async function assertServicesStopped(root, { allowMissingDotenv = false } = {}) {
  const ports = servicePorts(root, allowMissingDotenv);
  for (const port of new Set(ports)) {
    if (await occupied("127.0.0.1", port) || await occupied("::1", port)) {
      throw new Error(`Local port ${port} is in use. Stop the Coreza services before setup or launch.`);
    }
  }
  if (ports[0] === ports[1]) throw new Error("Backend and market-stream must use different local ports.");
  return ports;
}

module.exports = { assertServicesStopped };
