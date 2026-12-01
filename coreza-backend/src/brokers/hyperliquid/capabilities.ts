import { BrokerCapabilities } from "../capabilities";

export const hyperliquidCapabilities: BrokerCapabilities = {
  id: "hyperliquid",
  displayName: "Hyperliquid",

  nodeNames: {
    data: "Hyperliquid",
  },

  // Streaming is not wired yet; this source ID is reserved for it.
  streaming: {
    sourceId: "hyperliquid_stream",
  },

  streamParser: {
    separator: "@",
    symbolFirst: true,
  },

  // Spot candles are public, so only the account address is stored.
  credentialValidation: {
    requiredFields: [
      {
        key: "account_address",
        label: "Hyperliquid account address",
        pattern: /^0x[0-9a-fA-F]{40}$/,
      },
    ],
  },

  assetTypes: ["spot"],

  toolDescriptions: {
    data: "Get Hyperliquid spot market data including candles.",
  },
};
