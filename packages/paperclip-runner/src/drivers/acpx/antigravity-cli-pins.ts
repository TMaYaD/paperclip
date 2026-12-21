// Compiled-in copy of antigravity-cli-distributions.json; antigravity-cli-pins.test.ts
// keeps the two equal. A file read at launch never establishes trust.
export const ANTIGRAVITY_CLI_DISTRIBUTION = {
  version: "1.6.1",
  build: "1.6.1-5833254750781440",
  args: [
    "acp"
  ],
  environment: {
    AGY_CLI_DISABLE_AUTO_UPDATE: "1"
  },
  platforms: {
    "darwin-arm64": {
      executable: "agy",
      closureSha256: "abb4ff7bf64dd1d1882ab6cf292e7a4afaf2c4b6bc629e6be94828de2a0161c9",
      entries: [
        {
          path: "agy",
          sha256: "dac8e7543ff4327494157505beac2f0ceb9f4f36c8a2040a7508da451c3c202f",
          size: 300404064,
          executable: true
        }
      ]
    },
    "darwin-x64": {
      executable: "agy",
      closureSha256: "b7615f2b0a77d19bfb8273f9f1491084ac5c44ac8a8bb41e8285da29b66cd014",
      entries: [
        {
          path: "agy",
          sha256: "74c8043b339345e76c8b04d27d61b8856794d9e345a0abb5fecce33173fb261e",
          size: 315486432,
          executable: true
        }
      ]
    },
    "linux-x64": {
      executable: "agy",
      closureSha256: "966f11afc4d1fcc2796e39501806d6c126017db5eefd50e229d34cd26d745904",
      entries: [
        {
          path: "agy",
          sha256: "93a2c733b736b700109b4efe9455e553fd97727d69f3dd3974cda0229b899a57",
          size: 369959912,
          executable: true
        }
      ]
    },
    "linux-arm64": {
      executable: "agy",
      closureSha256: "00389e4cbbdc89133aef456a2af79f0e2031f23fcc89c43de0036eb303fe7662",
      entries: [
        {
          path: "agy",
          sha256: "c32b066ef5848426612943928e3c75d1fff754600c35257762bde95b56461110",
          size: 347755496,
          executable: true
        }
      ]
    }
  }
} as const;

export type AntigravityCliTarget = keyof typeof ANTIGRAVITY_CLI_DISTRIBUTION.platforms;
