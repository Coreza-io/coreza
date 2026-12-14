import { encodeIdentity, hasExactFields, readIdentityList } from "./eventIdentity";
import type { FillIdentity, FillIdentityScope, FillScopeComponent } from "./eventLedger";
import { isOrderAlias, orderAmount, orderDigest, readOrderAccount } from "./orderIdentity";

export function isSyntheticNativeId(value: unknown): value is string {
  return isOrderAlias(value) && value.length <= 64 && !/^(?:0+|unknown|null|undefined|none)$/i.test(value);
}

function readComponent(value: unknown): FillScopeComponent {
  if (hasExactFields(value, ["kind", "instrumentId"]) && value.kind === "instrument" && isOrderAlias(value.instrumentId))
    return { kind: "instrument", instrumentId: value.instrumentId };
  if (hasExactFields(value, ["kind", "orderId"]) && value.kind === "order" && isSyntheticNativeId(value.orderId))
    return { kind: "order", orderId: value.orderId };
  if (hasExactFields(value, ["kind", "segmentId"]) && value.kind === "trading_segment" && value.segmentId === "spot")
    return { kind: "trading_segment", segmentId: "spot" };
  throw new TypeError("Invalid fill identity scope");
}

export function fillScopeParts(scope: FillIdentityScope): readonly (readonly [string, string])[] {
  if (scope.kind === "account") return [];
  const components = scope.kind === "composite" ? scope.components : [scope];
  return components.map((part) => [part.kind, part.kind === "instrument" ? part.instrumentId
    : part.kind === "order" ? part.orderId : part.segmentId]);
}

export function readFillIdentity(value: unknown): FillIdentity {
  if (!hasExactFields(value, ["version", "account", "scope", "executionId"]) || value.version !== 1 ||
      !isSyntheticNativeId(value.executionId)) throw new TypeError("Invalid fill identity");
  const raw = value.scope;
  let scope: FillIdentityScope;
  if (hasExactFields(raw, ["kind"]) && raw.kind === "account") scope = { kind: "account" };
  else if (hasExactFields(raw, ["kind", "components"]) && raw.kind === "composite") {
    const entries = readIdentityList(raw.components);
    if (entries.length < 2 || entries.length > 3) throw new TypeError("Invalid composite fill scope");
    const components = entries.map(readComponent);
    const order = ["instrument", "order", "trading_segment"];
    if (components.some((part, i) => i > 0 && order.indexOf(part.kind) <= order.indexOf(components[i - 1].kind)))
      throw new TypeError("Noncanonical composite fill scope");
    scope = { kind: "composite", components: [components[0], components[1], ...components.slice(2)] };
  } else scope = readComponent(raw);
  return { version: 1, account: readOrderAccount(value.account), scope, executionId: value.executionId };
}

export function durableFillId(identity: FillIdentity) {
  const { account, scope, executionId } = identity;
  return orderDigest(encodeIdentity("coreza.live.order.execution", [
    account.broker, account.environment, account.accountId, scope.kind, fillScopeParts(scope), executionId,
  ]));
}

export function syntheticFillEconomics(value: unknown) {
  if (!hasExactFields(value, ["quantity", "price", "notional", "fee", "feeAsset", "mode"]) ||
      value.mode !== "individual" || !isOrderAlias(value.feeAsset)) throw new TypeError("Unsupported fill economics");
  return { quantity: orderAmount(value.quantity), price: orderAmount(value.price), notional: orderAmount(value.notional),
    fee: orderAmount(value.fee, true), feeAsset: value.feeAsset, mode: "individual" as const };
}
