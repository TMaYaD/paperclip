// @vitest-environment jsdom
// Fork regression coverage (TMaYaD/paperclip #13). Upstream pruned the DOM
// suite in IssueMonitorBanner.test.tsx; these cases cover the fork's Retry now action.

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { Issue } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { IssueMonitorBanner, IssueMonitorComposerStrip } from "./IssueMonitorBanner";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = new Date("2026-07-17T20:00:00.000Z");

describe("IssueMonitorBanner / IssueMonitorComposerStrip retry-now routing", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    vi.useRealTimers();
    container.remove();
  });

  function issueWithMonitor(nextCheckAt: string): Issue {
    return {
      executionState: { monitor: { status: "scheduled", nextCheckAt, attemptCount: 1, serviceName: "vercel-deploy" } },
      scheduledRetry: null,
    } as unknown as Issue;
  }

  it.each([IssueMonitorBanner, IssueMonitorComposerStrip])("routes retry-only actions to retry-now", (Surface) => {
    const onCheckNow = vi.fn();
    const onRetryNow = vi.fn();
    const issue = {
      status: "in_progress",
      scheduledRetry: {
        status: "scheduled_retry", scheduledRetryReason: "subscription_window_wait",
        scheduledRetryAt: new Date(NOW.getTime() + 18 * 60 * 60_000).toISOString(),
      },
    } as Issue;
    const root = createRoot(container);
    const render = (retryingNow = false) => flushSync(() => root.render(
      <Surface issue={issue} onCheckNow={onCheckNow} onRetryNow={onRetryNow} retryingNow={retryingNow} />,
    ));
    render();
    const button = container.querySelector("button")!;
    expect(button.textContent).toBe("Retry now");
    flushSync(() => button.click());
    expect(onRetryNow).toHaveBeenCalledTimes(1);
    expect(onCheckNow).not.toHaveBeenCalled();
    render(true);
    expect(container.querySelector("button")?.disabled).toBe(true);
    expect(container.querySelector("button")?.textContent).toBe("Retrying…");
    flushSync(() => root.unmount());
  });

  it("keeps a real monitor action when a retry is also present", () => {
    const onCheckNow = vi.fn();
    const onRetryNow = vi.fn();
    const issue = issueWithMonitor(new Date(NOW.getTime() + 60_000).toISOString());
    issue.scheduledRetry = {
      status: "scheduled_retry", scheduledRetryAt: NOW.toISOString(),
    } as Issue["scheduledRetry"];
    const root = createRoot(container);
    flushSync(() => root.render(<IssueMonitorBanner issue={issue} onCheckNow={onCheckNow} onRetryNow={onRetryNow} />));
    expect(container.querySelector("button")?.textContent).toBe("Check now");
    flushSync(() => container.querySelector("button")!.click());
    expect(onCheckNow).toHaveBeenCalledTimes(1);
    expect(onRetryNow).not.toHaveBeenCalled();
    flushSync(() => root.unmount());
  });
});
