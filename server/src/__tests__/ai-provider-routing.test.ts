import { describe, it, expect } from "vitest";
import {
  aiProviderRoutingSchema,
  aiRoutingHarness,
  aiRoutingModel,
  createAiConnectionSchema,
  isAiConnectionCompatible,
} from "@paperclipai/shared";
import { managedProviderRouting } from "../services/ai-provider-routing.js";

describe("provider routing", () => {
  it("routes managed OpenRouter accounts to direct and native Pi without OpenCode configuration", () => {
    const routing = aiProviderRoutingSchema.parse({ kind: "openrouter", protocol: "chat" });
    expect(aiRoutingHarness("paperclip_runner", "acpx", "pi")).toBe("pi_local");
    for (const adapterType of ["pi_local", "paperclip_runner"]) {
      expect(isAiConnectionCompatible({ provider: "openrouter", method: "api_key", routing }, adapterType, "openrouter/anthropic/model", "acpx", "pi")).toBe(true);
    }
    expect(aiRoutingModel(routing, "pi_local", "anthropic/model")).toBe("openrouter/anthropic/model");
    expect(aiRoutingModel(routing, "pi_local", "openrouter/anthropic/model")).toBe("openrouter/anthropic/model");
    const projected = managedProviderRouting(routing, "pi_local", "selected-pi-key", "anthropic/model");
    expect(projected).toMatchObject({ config: { model: "openrouter/anthropic/model" }, env: { OPENROUTER_API_KEY: "selected-pi-key" } });
    expect(projected.env).not.toHaveProperty("OPENCODE_CONFIG_CONTENT");
  });
  it.each(["messages", "chat", "responses"] as const)("routes a %s gateway to the Pi adapter but not to Pi on the New Runner", protocol => {
    const routing = aiProviderRoutingSchema.parse({ kind: "gateway", protocol, baseUrl: "https://gateway.example/v1" });
    const metadata = { provider: "anthropic", method: "api_key", routing } as const;
    expect(isAiConnectionCompatible(metadata, "pi_local", "paperclip/vendor-model")).toBe(true);
    expect(isAiConnectionCompatible(metadata, "paperclip_runner", "paperclip/vendor-model", "acpx", "pi")).toBe(false);
    expect(isAiConnectionCompatible({ ...metadata, method: "subscription" }, "pi_local", "paperclip/vendor-model")).toBe(false);
    expect(aiRoutingModel(routing, "pi_local", "vendor-model")).toBe("paperclip/vendor-model");
    expect(aiRoutingModel(routing, "pi_local", "paperclip/vendor-model")).toBe("paperclip/vendor-model");
  });
  it("accepts a chosen gateway account's binding for Pi only with a gateway model", () => {
    const binding = { provider: "anthropic", method: "api_key", mode: "delegated", connectionId: "c", grantId: "g" } as const;
    expect(isAiConnectionCompatible(binding, "pi_local", "paperclip/MiniMax-M3.1-Flash")).toBe(true);
    expect(isAiConnectionCompatible(binding, "pi_local", "anthropic/claude-sonnet-5-5")).toBe(true);
    expect(isAiConnectionCompatible(binding, "pi_local", "minimax/MiniMax-M3.1-Flash")).toBe(false);
    expect(isAiConnectionCompatible(binding, "paperclip_runner", "paperclip/MiniMax-M3.1-Flash", "acpx", "pi")).toBe(false);
    // A responsible-user default has no chosen account whose routing the service can check.
    expect(isAiConnectionCompatible({ provider: "anthropic", method: "api_key", mode: "responsible_user" }, "pi_local", "paperclip/MiniMax-M3.1-Flash")).toBe(false);
    // Native API-key metadata still needs a matching native model.
    expect(isAiConnectionCompatible({ provider: "anthropic", method: "api_key" }, "pi_local", "paperclip/MiniMax-M3.1-Flash")).toBe(false);
  });
  it("projects a Messages gateway into a Pi provider with a Bearer key and the selected model", () => {
    const routing = aiProviderRoutingSchema.parse({ kind: "gateway", protocol: "messages", auth: "bearer", baseUrl: "https://api.minimax.io/anthropic/", models: [{ id: "MiniMax-M4", label: "M4" }] });
    const projected = managedProviderRouting(routing, "pi_local", "sk-gateway-key", "paperclip/MiniMax-M3.1-Flash");
    expect(projected.config.model).toBe("paperclip/MiniMax-M3.1-Flash");
    expect(Object.keys(projected.env)).toEqual(["PAPERCLIP_PI_PROVIDERS"]);
    expect(JSON.parse(projected.env.PAPERCLIP_PI_PROVIDERS)).toEqual({
      paperclip: {
        baseUrl: "https://api.minimax.io/anthropic",
        api: "anthropic-messages",
        apiKey: "sk-gateway-key",
        authHeader: true,
        models: [{ id: "MiniMax-M3.1-Flash", name: "MiniMax-M3.1-Flash" }, { id: "MiniMax-M4", name: "M4" }],
      },
    });
  });
  it("projects Pi gateway protocols and authentication modes", () => {
    const provider = (route: Record<string, unknown>, key = "sk-key") =>
      JSON.parse(managedProviderRouting(aiProviderRoutingSchema.parse(route), "pi_local", key, "model").env.PAPERCLIP_PI_PROVIDERS).paperclip;
    expect(provider({ kind: "gateway", protocol: "messages", auth: "api_key", baseUrl: "https://gateway.example" })).toMatchObject({ api: "anthropic-messages", apiKey: "sk-key" });
    expect(provider({ kind: "gateway", protocol: "messages", auth: "api_key", baseUrl: "https://gateway.example" })).not.toHaveProperty("authHeader");
    expect(provider({ kind: "gateway", protocol: "chat", baseUrl: "https://gateway.example/v1" })).toMatchObject({ api: "openai-completions", apiKey: "sk-key" });
    expect(provider({ kind: "gateway", protocol: "responses", baseUrl: "https://gateway.example/v1" })).toMatchObject({ api: "openai-responses" });
    expect(provider({ kind: "local", protocol: "chat", auth: "none", baseUrl: "http://localhost:11434/v1" }, "")).toMatchObject({ api: "openai-completions", apiKey: "paperclip-no-auth" });
  });
  it.each(["$HOME", "!cat secret", "GATEWAY_KEY"])("refuses a Pi gateway key Pi would read as a reference: %s", key => {
    const routing = aiProviderRoutingSchema.parse({ kind: "gateway", protocol: "chat", baseUrl: "https://gateway.example/v1" });
    expect(() => managedProviderRouting(routing, "pi_local", key, "model")).toThrow(/format Pi cannot use/);
  });
  it.each(["openai", "anthropic", "google", "openrouter"] as const)("accepts Pi %s API keys only for matching models", provider => {
    expect(isAiConnectionCompatible({ provider, method: "api_key" }, "paperclip_runner", `${provider}/model`, "acpx", "pi")).toBe(true);
    expect(isAiConnectionCompatible({ provider, method: "subscription" }, "pi_local", `${provider}/model`)).toBe(false);
    expect(isAiConnectionCompatible({ provider, method: "subscription", mode: "responsible_user" }, "pi_local", `${provider}/model`)).toBe(true);
    expect(isAiConnectionCompatible({ provider, method: "api_key" }, "pi_local", "different/model")).toBe(false);
  });
  it.each([
    "https://user:secret@gateway.example/v1",
    "https://gateway.example/v1?key=secret",
    "http://169.254.169.254/",
    "file:///tmp/secret",
    "https://gateway.example/#secret",
  ])("rejects unsafe or credential-bearing endpoint %s", (baseUrl) => {
    expect(
      aiProviderRoutingSchema.safeParse({
        kind: "gateway",
        protocol: "responses",
        baseUrl,
      }).success,
    ).toBe(false);
  });
  it("requires exactly the selected credential and disallows routed subscriptions", () => {
    const input = {
      provider: "openai",
      method: "api_key",
      name: "Local",
      ownership: "personal",
      routing: {
        kind: "local",
        protocol: "responses",
        auth: "none",
        baseUrl: "http://localhost:11434/v1",
      },
    };
    expect(createAiConnectionSchema.safeParse(input).success).toBe(true);
    expect(
      createAiConnectionSchema.safeParse({ ...input, apiKey: "unwanted" })
        .success,
    ).toBe(false);
    expect(
      createAiConnectionSchema.safeParse({
        ...input,
        method: "subscription",
        loginSessionId: "session",
      }).success,
    ).toBe(false);
  });
  it("rejects unsupported protocols and excluded remote adapters", () => {
    const routing = aiProviderRoutingSchema.parse({
      kind: "gateway",
      protocol: "chat",
      baseUrl: "https://gateway.example/v1",
    });
    for (const adapter of [
      "codex_local",
      "claude_local",
      "http",
      "process",
      "openclaw_gateway",
      "hermes_gateway",
      "acpx_local",
    ])
      expect(
        isAiConnectionCompatible(
          { provider: "openai", method: "api_key", routing },
          adapter,
        ),
      ).toBe(false);
    expect(
      isAiConnectionCompatible(
        { provider: "openai", method: "api_key", routing },
        "opencode_local",
      ),
    ).toBe(true);
    expect(
      isAiConnectionCompatible(
        { provider: "openai", method: "api_key", routing },
        "paperclip_runner",
        "model",
        "aws_agentcore",
      ),
    ).toBe(false);
  });
  it.each(["gateway", "openrouter"] as const)("uses a terminal-filtered secret variable for Hermes %s authentication", kind => {
    const route = aiProviderRoutingSchema.parse({ kind, protocol: "chat", auth: "bearer", ...(kind === "gateway" ? { baseUrl: "https://gateway.example/v1" } : {}) });
    const projected = managedProviderRouting(route, "hermes_local", "selected-key", "fixture-model");
    expect(projected.env.OPENAI_API_KEY).toBe("selected-key");
    expect(projected.env.PAPERCLIP_AI_PROVIDER_KEY).toBeUndefined();
    expect(projected.hermesConfig).toContain('api_key: "${OPENAI_API_KEY}"');
    expect(projected.hermesConfig).not.toContain("selected-key");
    expect(Object.entries(projected.env).filter(([, value]) => value === "selected-key").map(([name]) => name)).toEqual(kind === "openrouter" ? ["OPENAI_API_KEY", "OPENROUTER_API_KEY"] : ["OPENAI_API_KEY"]);
  });
  it("routes OpenRouter through each harness's protocol without putting secrets in Codex config", () => {
    const routing = aiProviderRoutingSchema.parse({
      kind: "openrouter",
      protocol: "responses",
    });
    const codex = managedProviderRouting(
      routing,
      "codex_local",
      "fixture-secret",
      "openai/gpt-5.4",
    );
    expect(codex.codexConfig).toContain('wire_api = "responses"');
    expect(codex.codexConfig).not.toContain("fixture-secret");
    const claude = managedProviderRouting(
      routing,
      "claude_local",
      "fixture-secret",
      "anthropic/claude-sonnet-4.6",
    );
    expect(claude.env.ANTHROPIC_BASE_URL).toBe("https://openrouter.ai/api");
    expect(claude.env.ANTHROPIC_AUTH_TOKEN).toBe("fixture-secret");
    expect(claude.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe(
      "anthropic/claude-sonnet-4.6",
    );
    const opencode = managedProviderRouting(
      routing,
      "opencode_local",
      "fixture-secret",
      "anthropic/claude-sonnet-4.6",
    );
    expect(opencode.config.model).toBe(
      "openrouter/anthropic/claude-sonnet-4.6",
    );
  });
  it("projects only a Bedrock API key and rejects general AWS access keys", () => {
    const routing = aiProviderRoutingSchema.parse({
      kind: "bedrock",
      protocol: "bedrock",
      auth: "bearer",
      region: "us-east-1",
    });
    const projected = managedProviderRouting(
      routing,
      "claude_local",
      "fixture-bedrock-key",
      "bedrock-model",
    );
    expect(projected.env).toMatchObject({
      CLAUDE_CODE_USE_BEDROCK: "1",
      AWS_REGION: "us-east-1",
      AWS_BEARER_TOKEN_BEDROCK: "fixture-bedrock-key",
      AWS_EC2_METADATA_DISABLED: "true",
    });
    expect(aiProviderRoutingSchema.safeParse({ ...routing, auth: "aws_credentials" }).success).toBe(false);
    for (const key of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"]) expect(projected.env).not.toHaveProperty(key);
  });
});
