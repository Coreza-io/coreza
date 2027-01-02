import { encodeIdentity, isCanonicalUuid } from "./eventIdentity";
import { orderDigest } from "./orderIdentity";

export type NativeAlpacaCredentialScope = Readonly<{
  kind: "credential-v1";
  broker: "alpaca";
  environment: "paper" | "live";
  userId: string;
  credentialId: string;
}>;

export function nativeCredentialScope(userId: string, credentialId: string, environment: "paper" | "live"): NativeAlpacaCredentialScope {
  if (!isCanonicalUuid(userId) || !isCanonicalUuid(credentialId) || (environment !== "paper" && environment !== "live")) {
    throw new Error("Native Alpaca credential identity is invalid");
  }
  return { kind: "credential-v1", broker: "alpaca", environment, userId, credentialId };
}

export type NativeBrokerCredentialScope = Readonly<{
  kind: "credential-v1";
  broker: "binance" | "dhan";
  environment: "live" | "testnet";
  userId: string;
  credentialId: string;
  market: "spot" | "futures" | "orders";
  instrument: string;
  routeKey: string;
}>;
export type NativeCredentialScope = NativeAlpacaCredentialScope | NativeBrokerCredentialScope;

export function nativeCredentialKey(scope: NativeCredentialScope): string {
  if (scope.broker !== "alpaca") {
    if (!isCanonicalUuid(scope.userId) || !isCanonicalUuid(scope.credentialId) || !/^[a-f0-9]{64}$/.test(scope.routeKey) ||
        (scope.broker === "binance" ? !["live", "testnet"].includes(scope.environment) ||
          !["spot", "futures"].includes(scope.market) || !/^[A-Z0-9_]{1,32}$/.test(scope.instrument)
          : scope.environment !== "live" || scope.market !== "orders" || scope.instrument !== "")) {
      throw new Error("Native broker credential identity is invalid");
    }
    return orderDigest(encodeIdentity("coreza.live.native.broker-scope.v1", [
      scope.broker, scope.environment, scope.userId, scope.credentialId, scope.market, scope.instrument, scope.routeKey,
    ]));
  }
  return orderDigest(encodeIdentity("coreza.live.native.credential-scope.v1", [
    scope.broker, scope.environment, scope.userId, scope.credentialId,
  ]));
}
