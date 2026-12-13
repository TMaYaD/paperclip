// @vitest-environment jsdom

// Fork-only coverage (TMaYaD/paperclip #72): upstream removed the original
// ConnectionIntentInteractionBody suite, so the durable GitHub installation
// hint for a failed Cloud connector callback is covered here.

import { act as reactAct } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ConnectionIntentInteraction } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  issueThreadInteractionFixtureMeta,
  pendingConnectionIntentInteraction,
  retryConnectionIntentInteraction,
} from "@/fixtures/issueThreadInteractionFixtures";
import { ConnectionIntentInteractionBody } from "./ConnectionIntentInteractionBody";

const setupOptionsMock = vi.hoisted(() => vi.fn());

vi.mock("@/api/email", () => ({ emailApi: {
  credentials: async () => [], list: async () => [], control: async () => ({}),
  connect: async () => ({}), setup: async () => ({}),
} }));
vi.mock("@/api/ai-connections", () => ({ aiConnectionsApi: { setDefault: vi.fn() } }));
vi.mock("@/api/tools", () => ({ toolsApi: {
  getConnectionInstalls: async () => ({ installs: [] }),
  putConnectionInstalls: vi.fn(),
} }));
vi.mock("@/api/agents", () => ({ agentsApi: { adoptAiConnection: vi.fn(), get: vi.fn(), update: vi.fn() } }));
vi.mock("@/api/connection-intents", () => ({
  connectionIntentsApi: {
    setupOptions: (...args: unknown[]) => setupOptionsMock(...args),
    complete: vi.fn(),
    decline: vi.fn(),
    setPhase: vi.fn(),
  },
}));
vi.mock("./ConnectionSetupFlow", () => ({ ConnectionSetupFlow: () => <div data-testid="shared-connection-setup" /> }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let queryClient: QueryClient;

async function flush() {
  await reactAct(async () => {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  });
}

async function waitForAssertion(assertion: () => void, attempts = 20) {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await flush();
    try { assertion(); return; } catch (error) { lastError = error; }
  }
  throw lastError;
}

function renderBody(interaction: ConnectionIntentInteraction) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  void reactAct(() => {
    root?.render(
      <QueryClientProvider client={queryClient}>
        <ConnectionIntentInteractionBody
          interaction={interaction}
          currentUserId={issueThreadInteractionFixtureMeta.currentUserId}
          addresseeLabel="Carol"
        />
      </QueryClientProvider>,
    );
  });
}

async function unmount() {
  if (root) await reactAct(() => root?.unmount());
  await queryClient?.cancelQueries();
  queryClient?.clear();
  host?.remove();
  root = null;
  host = null;
}

beforeEach(() => {
  setupOptionsMock.mockReset();
});

afterEach(unmount);

describe("ConnectionIntentInteractionBody Cloud connector failure hint (fork)", () => {
  it("shows saved GitHub installation guidance after refetch and rejects unsafe links", async () => {
    const failed = { ...retryConnectionIntentInteraction, id: pendingConnectionIntentInteraction.id, payload: { ...retryConnectionIntentInteraction.payload,
      oauthFailure: { code: "github_installation_required" as const, installationUrl: "https://github.com/apps/paperclip/installations/new" } } };
    setupOptionsMock.mockResolvedValue({ interaction: failed, existingConnections: [] });
    renderBody(pendingConnectionIntentInteraction);
    await waitForAssertion(() => expect(document.body.textContent).toContain("Install Paperclip and grant at least one repository"));
    expect(document.querySelector('a[href="https://github.com/apps/paperclip/installations/new"]')).not.toBeNull();

    setupOptionsMock.mockResolvedValue({ interaction: { ...failed, payload: { ...failed.payload, oauthFailure: {
      code: "github_installation_required", installationUrl: "https://evil.example/install" } } }, existingConnections: [] });
    await unmount();
    renderBody(pendingConnectionIntentInteraction);
    await flush();
    expect(document.querySelector('a[href="https://evil.example/install"]')).toBeNull();
  });
});
