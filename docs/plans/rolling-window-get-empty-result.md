# Rolling Window Get returns an empty result

## Current behavior on Dev

Get looks up the buffer for the current user, workflow, execution, symbol, and timeframe. A stored buffer returns a successful node result with its candles newest first. A missing buffer already has empty data, but both Get paths wrap it in an error. The editor endpoint also returns a 404 with `data: null` when Get runs before any execution context has been created.

## Expected output

A valid Get with no buffer returns `status: "success"` and the normal Rolling Window payload in `data`. The editor endpoint returns HTTP 200. For example, a Get for BTCUSDT at 1m returns:

```json
{
  "count": 0,
  "isReady": false,
  "latest": null,
  "window": [],
  "found": false,
  "size": 0,
  "remaining": 0,
  "symbol": "BTCUSDT",
  "timeframe": "1m"
}
```

`found: false` identifies a missing buffer. `isReady: false` lets downstream nodes use the same readiness check they use for a partially filled buffer.

## Minimal implementation

1. In the [editor storage route](../../coreza-backend/src/routes/storage.ts), keep the read-only `getExistingContext` lookup and use optional access to read the scoped buffer. An unavailable context yields the same empty result as a missing key, so Get can run before Set. Pass the lookup result and the normalized symbol and timeframe to `buildRollingWindowPayload` inside the existing success response.
2. In the [workflow executor](../../coreza-backend/src/nodes/executors/IndicatorsExecutor.ts), pass the scoped lookup result and the normalized symbol and timeframe directly into the existing success response. The [shared payload builder](../../coreza-backend/src/engine/rollingWindowHelpers.ts) already supplies the empty defaults.

Get remains read-only. Both paths retain their current input validation, execution-key scoping, and response metadata. The change is limited to the two backend Get paths. Testing is outside this plan.
