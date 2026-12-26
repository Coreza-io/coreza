const literalAuthFields = ["bearer_token", "basic_username", "basic_password", "api_key_value"];

export const HTTP_CREDENTIAL_SERVICE = "httprequest";
export const HTTP_CREDENTIAL_REQUIRED = "Replace inline HTTP authentication with a saved HTTP credential before writing, copying, or replaying this workflow.";

export const isHttpCredentialField = (key: string): boolean =>
  /authorization|cookie|apikey|token|password|secret|signature|privatekey|listenkey/i.test(key.replace(/[^a-z0-9]/gi, ""));

function containsCredentialField(value: unknown, customField?: unknown, depth = 0): boolean {
  if (!value || typeof value !== "object") return false;
  if (depth > 64) return true;
  return Object.entries(value).some(([key, entry]) =>
    ((isHttpCredentialField(key) || key === customField) && entry !== "" && entry != null) ||
    containsCredentialField(entry, customField, depth + 1));
}

export function hasHttpCredentialOutput(name: unknown, output: unknown): boolean {
  return typeof name === "string" && name.toLowerCase() === HTTP_CREDENTIAL_SERVICE && containsCredentialField(output);
}

export function hasInlineHttpAuth(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  const { name, type, values, data, pinnedOutput } = node as {
    name?: unknown;
    type?: unknown;
    values?: Record<string, unknown>;
    data?: { definition?: { name?: string }; values?: Record<string, unknown>; pinnedOutput?: unknown };
    pinnedOutput?: unknown;
  };
  const nodeName = data?.definition?.name ?? name ?? type;
  const parameters = values ?? data?.values;
  if (typeof nodeName !== "string" || nodeName.toLowerCase() !== HTTP_CREDENTIAL_SERVICE) return false;
  if (hasHttpCredentialOutput(nodeName, pinnedOutput ?? data?.pinnedOutput)) return true;
  if (!parameters) return false;
  if (literalAuthFields.some(key => parameters[key] !== "" && parameters[key] != null)) return true;

  const keyName = typeof parameters.api_key_name === "string" ? parameters.api_key_name : undefined;
  function containsAuthRow(rows: unknown, header: boolean): boolean {
    return Array.isArray(rows) && rows.some(row => {
      const name = row?.key ?? row?.name;
      if (typeof name !== "string" || row.value === "" || row.value == null) return false;
      return isHttpCredentialField(name) || (header ? name.toLowerCase() === keyName?.toLowerCase() : name === keyName);
    });
  }
  if (containsAuthRow(parameters.headers, true) || containsAuthRow(parameters.form_data, false)) return true;
  if (typeof parameters.url === "string") {
    try {
      const url = new URL(parameters.url);
      if (url.username || url.password) return true;
      for (const key of url.searchParams.keys()) {
        if (isHttpCredentialField(key) || key === parameters.api_key_name) return true;
      }
    } catch { /* Expressions and invalid URLs are handled during execution. */ }
  }
  const customBodyField = parameters.api_key_location === "body" ? parameters.api_key_name : undefined;
  if (typeof parameters.json_body !== "string") return containsCredentialField(parameters.json_body, customBodyField);
  try {
    return containsCredentialField(JSON.parse(parameters.json_body), customBodyField);
  } catch {
    return false;
  }
}
