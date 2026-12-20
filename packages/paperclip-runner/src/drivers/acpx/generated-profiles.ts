// Generated from acpx-profiles.json, cursor-distributions.json and antigravity-distributions.json. Do not edit.
export const QUALIFIED_ACPX_VERSION = "0.22.0" as const;
export const ACPX_DRIVER_KIND = "acpx_runtime" as const;
export const ACPX_DRIVER_PROTOCOL_VERSION = 1 as const;

export const QUALIFIED_ACPX_PROFILE_DATA = {
  "antigravity": {
    "driverKind": "acpx_runtime",
    "protocolVersion": 1,
    "acpxVersion": "0.22.0",
    "agent": "antigravity",
    "agentProfileVersion": 3,
    "agentServerPackage": "native:antigravity-cli",
    "agentServerVersion": "1.6.1",
    "agentRuntimePackage": null,
    "agentRuntimeVersion": null,
    "commandDigest": "sha256:62d4357cef9ab9ca3c23941ba8aaa545018a979a70c5f2c6613c2f1aa0174ae9",
    "permissionPolicy": "interactive"
  },
  "grok": {
    "driverKind": "acpx_runtime",
    "protocolVersion": 1,
    "acpxVersion": "0.22.0",
    "agent": "grok",
    "agentProfileVersion": 20,
    "agentServerPackage": "builtin:grok-acp",
    "agentServerVersion": "1",
    "agentRuntimePackage": "native:grok",
    "agentRuntimeVersion": "1.0.13",
    "commandDigest": "sha256:f0b698395a3704ed2ffaf84ea19bdb20c36c8a0a70b7c629c7b6ffe144e59e55",
    "permissionPolicy": "interactive"
  },
  "pi": {
    "driverKind": "acpx_runtime",
    "protocolVersion": 1,
    "acpxVersion": "0.22.0",
    "agent": "pi",
    "agentProfileVersion": 37,
    "agentServerPackage": "pi-acp",
    "agentServerVersion": "0.0.33",
    "agentRuntimePackage": "@earendil-works/pi-coding-agent",
    "agentRuntimeVersion": "1.0.0",
    "commandDigest": "sha256:42e186b921f36accf3087cf64986a88346dcdb0bdf78c2ef44a2c4f8abd3453a",
    "permissionPolicy": "interactive"
  },
  "cursor": {
    "driverKind": "acpx_runtime",
    "protocolVersion": 1,
    "acpxVersion": "0.22.0",
    "agent": "cursor",
    "agentProfileVersion": 17,
    "agentServerPackage": "cursor-agent",
    "agentServerVersion": "2026.09.26-dd393fe",
    "agentRuntimePackage": null,
    "agentRuntimeVersion": null,
    "commandDigest": "sha256:c2e39f931fdb89eb226ddee17bdcd16ad14c80fe4d311a41df89f2947d72103d",
    "permissionPolicy": "interactive"
  },
  "copilot": {
    "driverKind": "acpx_runtime",
    "protocolVersion": 1,
    "acpxVersion": "0.22.0",
    "agent": "copilot",
    "agentProfileVersion": 92,
    "agentServerPackage": "@github/copilot",
    "agentServerVersion": "1.0.88",
    "agentRuntimePackage": null,
    "agentRuntimeVersion": null,
    "commandDigest": "sha256:4ec9c9d399e0f97d3addd9ac3333a69588a8103d5e534e206c02604432d89f9b",
    "permissionPolicy": "interactive"
  },
  "claude": {
    "driverKind": "acpx_runtime",
    "protocolVersion": 1,
    "acpxVersion": "0.22.0",
    "agent": "claude",
    "agentProfileVersion": 1,
    "agentServerPackage": "@agentclientprotocol/claude-agent-acp",
    "agentServerVersion": "0.73.0",
    "agentRuntimePackage": "@anthropic-ai/claude-agent-sdk",
    "agentRuntimeVersion": "0.3.328",
    "commandDigest": "sha256:9d73d1f0f121fb96cc8badb28c22d5bff02d8582eb2e40360a81c189e1b9422a",
    "permissionPolicy": "interactive"
  },
  "codex": {
    "driverKind": "acpx_runtime",
    "protocolVersion": 1,
    "acpxVersion": "0.22.0",
    "agent": "codex",
    "agentProfileVersion": 1,
    "agentServerPackage": "@agentclientprotocol/codex-acp",
    "agentServerVersion": "1.6.2",
    "agentRuntimePackage": "@openai/codex",
    "agentRuntimeVersion": "0.170.0",
    "commandDigest": "sha256:12dc8a4af43958cb0093ad9fffc8c8eaab849ff0579f0ff12db669f59bc5402f",
    "permissionPolicy": "interactive"
  },
  "kimi": {
    "driverKind": "acpx_runtime",
    "protocolVersion": 1,
    "acpxVersion": "0.22.0",
    "agent": "kimi",
    "agentProfileVersion": 17,
    "agentServerPackage": "@moonshot-ai/kimi-code",
    "agentServerVersion": "2.3.3",
    "agentRuntimePackage": null,
    "agentRuntimeVersion": null,
    "commandDigest": "sha256:6ee5fb7ac18c1361ac63effe9117d08ed129add8349756a140e73e0c86ba5da7",
    "permissionPolicy": "interactive"
  }
} as const;

export const CURSOR_DISTRIBUTION_PINS = {
  "darwin-arm64": {
    "closureSha256": "257424bd48e35412091c6adfc61e4648e836757ec1d240d890bba81a24918c30",
    "executable": "node",
    "entrypoint": "index.js"
  },
  "darwin-x64": {
    "closureSha256": "6f28c799c5afdc64fbdff8a2157f565f17ae7615efe014ac389d63bf70cf2be2",
    "executable": "node",
    "entrypoint": "index.js"
  },
  "linux-x64": {
    "closureSha256": "eadb8bb8ffb0450455b15b88c9b230307a9e149958a0c452d16dd157b4633d74",
    "executable": "node",
    "entrypoint": "index.js"
  }
} as const;

export const ANTIGRAVITY_RUNTIME_VERSION = "1.6.1" as const;

export const ANTIGRAVITY_DISTRIBUTION_PINS = {
  "darwin-arm64": {
    "closureSha256": "abb4ff7bf64dd1d1882ab6cf292e7a4afaf2c4b6bc629e6be94828de2a0161c9",
    "executable": "agy",
    "args": [
      "acp"
    ]
  },
  "darwin-x64": {
    "closureSha256": "b7615f2b0a77d19bfb8273f9f1491084ac5c44ac8a8bb41e8285da29b66cd014",
    "executable": "agy",
    "args": [
      "acp"
    ]
  },
  "linux-x64": {
    "closureSha256": "966f11afc4d1fcc2796e39501806d6c126017db5eefd50e229d34cd26d745904",
    "executable": "agy",
    "args": [
      "acp"
    ]
  },
  "linux-arm64": {
    "closureSha256": "00389e4cbbdc89133aef456a2af79f0e2031f23fcc89c43de0036eb303fe7662",
    "executable": "agy",
    "args": [
      "acp"
    ]
  }
} as const;
