import "../index.css";

import { ThreadId, type DesktopBridge, type DesktopQuitConfirmationRequest } from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { page, userEvent } from "vitest/browser";
import { afterEach, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

import { useStore } from "~/store";
import { APP_DISPLAY_NAME } from "~/branding";
import { APP_SETTINGS_STORAGE_KEY } from "~/appSettingsStorage";

import { RunningChatsQuitCoordinator } from "./RunningChatsQuitCoordinator";

vi.mock("~/lib/wsHttpUrl", async (original) => ({
  ...(await original<typeof import("../lib/wsHttpUrl")>()),
  resolveWsHttpUrl: () => "",
}));

const originalBridge = window.desktopBridge;
const originalState = useStore.getState();
const originalStoredSettings = window.localStorage.getItem(APP_SETTINGS_STORAGE_KEY);

afterEach(() => {
  if (originalBridge) window.desktopBridge = originalBridge;
  else delete window.desktopBridge;
  useStore.setState(originalState, true);
  if (originalStoredSettings === null) window.localStorage.removeItem(APP_SETTINGS_STORAGE_KEY);
  else window.localStorage.setItem(APP_SETTINGS_STORAGE_KEY, originalStoredSettings);
});

function installBridge() {
  let request: ((payload: DesktopQuitConfirmationRequest) => void) | undefined;
  const reply = vi.fn();
  const reveal = vi.fn();
  window.desktopBridge = {
    onQuitConfirmationRequest: (listener) => {
      request = listener;
      return () => {
        request = undefined;
      };
    },
    replyQuitConfirmation: reply,
    revealQuitConfirmation: reveal,
  } as Pick<
    DesktopBridge,
    "onQuitConfirmationRequest" | "replyQuitConfirmation" | "revealQuitConfirmation"
  > as DesktopBridge;
  return {
    request: (requestId: string) => request?.({ requestId, presentation: "in-app" }),
    reply,
    reveal,
  };
}

async function renderCoordinator() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { enabled: false, retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <RunningChatsQuitCoordinator />
    </QueryClientProvider>,
  );
}

it("asks for an idle quit only while the question is on, and remembers turning it off", async () => {
  const title = `Quit ${APP_DISPLAY_NAME}?`;
  const bridge = installBridge();
  useStore.setState({
    sidebarThreadSummaryById: {},
    threadSessionById: {},
    threadShellById: {},
    threadsHydrated: true,
  });

  const screen = await renderCoordinator();
  try {
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();

    bridge.request("q1");
    await expect
      .element(page.getByRole("alertdialog", { name: title }), { timeout: 5000 })
      .toBeVisible();
    expect(bridge.reveal).toHaveBeenCalledWith("q1");
    expect(bridge.reply).toHaveBeenCalledWith({
      requestId: "q1",
      phase: "ready",
      runningCount: 0,
      chats: [],
    });
    await expect.element(page.getByRole("checkbox").first()).not.toBeChecked();
    await userEvent.keyboard("{Escape}");
    expect(bridge.reply).toHaveBeenCalledWith({ requestId: "q1", phase: "decision", allow: false });

    bridge.request("q2");
    await expect
      .element(page.getByRole("alertdialog", { name: title }), { timeout: 5000 })
      .toBeVisible();
    await page.getByRole("checkbox").first().click();
    await expect.element(page.getByRole("checkbox").first()).toBeChecked();
    expect(window.localStorage.getItem(APP_SETTINGS_STORAGE_KEY)).toContain(
      '"askBeforeQuitting":false',
    );
    await userEvent.keyboard("{Escape}");
    expect(bridge.reply).toHaveBeenCalledWith({ requestId: "q2", phase: "decision", allow: false });

    bridge.request("q3");
    await expect.element(page.getByRole("alertdialog"), { timeout: 5000 }).not.toBeInTheDocument();
    expect(bridge.reply).toHaveBeenCalledWith({ requestId: "q3", phase: "decision", allow: true });
  } finally {
    await screen.unmount();
  }
});

it("always asks while a chat is running and quits through the resume path", async () => {
  const bridge = installBridge();
  const threadId = ThreadId.makeUnsafe("thread-running");
  useStore.setState({
    sidebarThreadSummaryById: {
      [threadId]: {
        id: threadId,
        projectId: "project-1" as never,
        title: "Fix the tray",
        modelSelection: { provider: "codex", model: "gpt-5.4" },
        interactionMode: "default",
        envMode: "local",
        branch: null,
        worktreePath: null,
        session: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        archivedAt: null,
        updatedAt: "2026-01-01T00:00:00.000Z",
        latestTurn: null,
        latestUserMessageAt: null,
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        hasActionableProposedPlan: false,
        hasLiveTailWork: true,
        pendingBackgroundWorkCount: 0,
      },
    },
    threadSessionById: {},
    threadShellById: {},
    threadsHydrated: true,
  });
  window.localStorage.setItem(
    APP_SETTINGS_STORAGE_KEY,
    JSON.stringify({ askBeforeQuitting: false, resumeChatsAfterQuit: false }),
  );

  const screen = await renderCoordinator();
  try {
    bridge.request("q1");
    await expect.element(page.getByRole("alertdialog"), { timeout: 5000 }).toBeVisible();
    await expect.element(page.getByText("Fix the tray")).toBeVisible();

    await page.getByRole("button", { name: "Quit", exact: true }).click();
    await expect
      .poll(() => bridge.reply.mock.calls.some(([reply]) => reply.phase === "decision"))
      .toBe(true);
    expect(bridge.reply).toHaveBeenCalledWith({ requestId: "q1", phase: "decision", allow: true });
  } finally {
    await screen.unmount();
  }
});
