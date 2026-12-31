import { encodeIdentity, isCanonicalUuid } from "./eventIdentity";
import { orderDigest } from "./orderIdentity";

export type NativeCredentialScope = Readonly<{
  kind: "credential-v1";
  broker: "alpaca";
  environment: "paper" | "live";
  userId: string;
  credentialId: string;
}>;

export function nativeCredentialScope(userId: string, credentialId: string, environment: "paper" | "live"): NativeCredentialScope {
  if (!isCanonicalUuid(userId) || !isCanonicalUuid(credentialId) || (environment !== "paper" && environment !== "live")) {
    throw new Error("Native Alpaca credential identity is invalid");
  }
  return { kind: "credential-v1", broker: "alpaca", environment, userId, credentialId };
}

export function nativeCredentialKey(scope: NativeCredentialScope): string {
  return orderDigest(encodeIdentity("coreza.live.native.credential-scope.v1", [
    scope.broker, scope.environment, scope.userId, scope.credentialId,
  ]));
}
