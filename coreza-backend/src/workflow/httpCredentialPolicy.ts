const literalAuthFields = ["bearer_token", "basic_username", "basic_password", "api_key_value"];

export const HTTP_CREDENTIAL_SERVICE = "httprequest";
export const HTTP_CREDENTIAL_REQUIRED = "Replace inline HTTP authentication with a saved HTTP credential before saving, exporting, or copying this workflow.";

export const isHttpCredentialField = (key: string): boolean =>
  /authorization|cookie|apikey|token|password|secret|signature|privatekey|listenkey/i.test(key.replace(/[^a-z0-9]/gi, ""));

function containsCredentialField(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, entry]) =>
    (isHttpCredentialField(key) && entry !== "" && entry != null) || containsCredentialField(entry));
}

export function hasInlineHttpAuth(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  const { name, type, values, data } = node as {
    name?: unknown;
    type?: unknown;
    values?: Record<string, unknown>;
    data?: { definition?: { name?: string }; values?: Record<string, unknown> };
  };
  const nodeName = data?.definition?.name ?? name ?? type;
  const parameters = values ?? data?.values;
  if (typeof nodeName !== "string" || nodeName.toLowerCase() !== HTTP_CREDENTIAL_SERVICE || !parameters) return false;
  if (literalAuthFields.some(key => parameters[key] !== "" && parameters[key] != null)) return true;

  for (const rows of [parameters.headers, parameters.form_data]) {
    if (Array.isArray(rows) && rows.some(row => typeof (row?.key ?? row?.name) === "string" &&
      isHttpCredentialField(row.key ?? row.name) && row.value !== "" && row.value != null)) return true;
  }
  if (typeof parameters.url === "string") {
    try {
      const url = new URL(parameters.url);
      if (url.username || url.password) return true;
      for (const key of url.searchParams.keys()) {
        if (isHttpCredentialField(key) || key === parameters.api_key_name) return true;
      }
    } catch { /* Expressions and invalid URLs are handled during execution. */ }
  }
  if (typeof parameters.json_body !== "string") return containsCredentialField(parameters.json_body);
  try {
    return containsCredentialField(JSON.parse(parameters.json_body));
  } catch {
    return false;
  }
}
