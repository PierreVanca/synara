// FILE: runningChatsQuitGuard.ts
// Purpose: Coordinates the renderer Stay/Quit handshake before a user-initiated desktop quit.
// Layer: Desktop quit policy
// Depends on: Quit confirmation IPC payloads from the renderer.

import type {
  DesktopQuitConfirmationChat,
  DesktopQuitConfirmationPresentation,
  DesktopQuitConfirmationReference,
  DesktopQuitConfirmationRequest,
  DesktopQuitConfirmationResponse,
} from "@synara/contracts";

const DEFAULT_READY_TIMEOUT_MS = 3000;
/**
 * How long a repeated ⌘Q waits for the page to answer its open question. The
 * page's own resume write is bounded below this; unanswered means the page
 * cannot finish, so the repeat quits anyway.
 */
const DEFAULT_REPEAT_TIMEOUT_MS = 2000;

export function shouldPromptForRunningChatsBeforeQuit(reason: string): boolean {
  return reason === "window-close" || reason === "before-quit";
}

export function quitConfirmationPresentationForPlatform(): DesktopQuitConfirmationPresentation {
  return "in-app";
}

export function parseQuitConfirmationRequest(
  payload: unknown,
): DesktopQuitConfirmationRequest | null {
  if (payload == null || typeof payload !== "object") {
    return null;
  }
  const requestId = (payload as { readonly requestId?: unknown }).requestId;
  if (typeof requestId !== "string" || requestId.trim().length === 0) {
    return null;
  }
  const presentationRaw = (payload as { readonly presentation?: unknown }).presentation;
  return {
    requestId,
    presentation: presentationRaw === "native" ? "native" : "in-app",
  };
}

function parseQuitConfirmationChats(value: unknown): DesktopQuitConfirmationChat[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const chats: DesktopQuitConfirmationChat[] = [];
  for (const item of value) {
    if (item == null || typeof item !== "object") {
      continue;
    }
    const id = (item as { readonly id?: unknown }).id;
    const title = (item as { readonly title?: unknown }).title;
    if (typeof id !== "string" || id.trim().length === 0) {
      continue;
    }
    chats.push({
      id,
      title: typeof title === "string" ? title : "",
    });
  }
  return chats;
}

export function parseQuitConfirmationResponse(
  payload: unknown,
): DesktopQuitConfirmationResponse | null {
  if (payload == null || typeof payload !== "object") {
    return null;
  }
  const record = payload as {
    readonly requestId?: unknown;
    readonly phase?: unknown;
    readonly runningCount?: unknown;
    readonly chats?: unknown;
    readonly allow?: unknown;
  };
  if (typeof record.requestId !== "string" || record.requestId.trim().length === 0) {
    return null;
  }
  if (record.phase === "ready") {
    if (typeof record.runningCount !== "number" || !Number.isFinite(record.runningCount)) {
      return null;
    }
    return {
      requestId: record.requestId,
      phase: "ready",
      runningCount: record.runningCount,
      chats: parseQuitConfirmationChats(record.chats),
    };
  }
  if (record.phase === "decision" && typeof record.allow === "boolean") {
    return {
      requestId: record.requestId,
      phase: "decision",
      allow: record.allow,
    };
  }
  return null;
}

/** A reference the page can match to the question it is showing. */
export function parseQuitConfirmationReference(
  payload: unknown,
): DesktopQuitConfirmationReference | null {
  if (payload == null || typeof payload !== "object") {
    return null;
  }
  const requestId = (payload as { readonly requestId?: unknown }).requestId;
  if (typeof requestId !== "string" || requestId.trim().length === 0) {
    return null;
  }
  return { requestId };
}

export interface RunningChatsQuitGuard {
  readonly hasAllowedQuit: () => boolean;
  readonly hasPendingAsk: () => boolean;
  /** Whether `requestId` names the question this process is still waiting on. */
  readonly isPendingRequest: (requestId: string) => boolean;
  readonly cancelPending: () => void;
  /**
   * Resolve the pending ask as allowed WITHOUT latching `allowed` — a dead
   * renderer proved the ask can never be answered, not that the user said
   * yes, so a later quit must still get to ask.
   */
  readonly allowPending: () => void;
  /**
   * A repeated quit asks the page to answer the question it is showing, so the
   * same interrupt and resume path runs as when the user presses Quit. False
   * when there is no shown question to answer yet.
   */
  readonly repeatQuit: (notify: (requestId: string) => void) => boolean;
  readonly receiveResponse: (payload: unknown) => void;
  readonly askRenderer: (input: {
    readonly send: (request: DesktopQuitConfirmationRequest) => void;
    readonly isRendererAvailable: () => boolean;
    readonly readyTimeoutMs?: number;
    readonly repeatTimeoutMs?: number;
    readonly presentation?: DesktopQuitConfirmationPresentation;
    /** Tells the page that a question it may still be showing is no longer open. */
    readonly withdraw?: (requestId: string) => void;
    readonly presentNativeConfirmation?: (
      chats: ReadonlyArray<DesktopQuitConfirmationChat>,
    ) => boolean | Promise<boolean>;
  }) => Promise<boolean>;
}

interface PendingQuitConfirmation {
  readonly requestId: string;
  readonly presentation: DesktopQuitConfirmationPresentation;
  readonly presentNativeConfirmation:
    | ((chats: ReadonlyArray<DesktopQuitConfirmationChat>) => boolean | Promise<boolean>)
    | undefined;
  readonly withdraw: ((requestId: string) => void) | undefined;
  readonly repeatTimeoutMs: number;
  waitingForDecision: boolean;
  readyTimer: ReturnType<typeof setTimeout> | null;
  repeatTimer: ReturnType<typeof setTimeout> | null;
  readonly resolve: (allow: boolean) => void;
}

export function makeRunningChatsQuitGuard(
  createRequestId: () => string = () => crypto.randomUUID(),
): RunningChatsQuitGuard {
  let allowed = false;
  let inFlight: Promise<boolean> | null = null;
  let pending: PendingQuitConfirmation | null = null;

  const clearTimers = (current: PendingQuitConfirmation | null): void => {
    if (current?.readyTimer) {
      clearTimeout(current.readyTimer);
      current.readyTimer = null;
    }
    if (current?.repeatTimer) {
      clearTimeout(current.repeatTimer);
      current.repeatTimer = null;
    }
  };

  const finish = (allow: boolean, options?: { readonly withdraw?: boolean }): void => {
    const current = pending;
    pending = null;
    clearTimers(current);
    if (allow) {
      allowed = true;
    }
    if (options?.withdraw && current) {
      try {
        current.withdraw?.(current.requestId);
      } catch {
        // A page that cannot hear the withdrawal just keeps a stale dialog.
      }
    }
    current?.resolve(allow);
  };

  const presentNativeSheet = (
    current: PendingQuitConfirmation,
    chats: ReadonlyArray<DesktopQuitConfirmationChat>,
  ): void => {
    const presenter = current.presentNativeConfirmation;
    if (!presenter) {
      finish(true);
      return;
    }
    const requestId = current.requestId;
    void Promise.resolve()
      .then(() => presenter(chats))
      .then(
        (allow) => {
          if (pending?.requestId === requestId) {
            finish(allow);
          }
        },
        () => {
          if (pending?.requestId === requestId) {
            finish(true);
          }
        },
      );
  };

  return {
    hasAllowedQuit: () => allowed,
    hasPendingAsk: () => pending !== null,
    isPendingRequest: (requestId) => pending?.requestId === requestId,
    cancelPending(): void {
      finish(false, { withdraw: true });
    },
    allowPending(): void {
      const current = pending;
      pending = null;
      clearTimers(current);
      current?.resolve(true);
    },
    repeatQuit(notify): boolean {
      const current = pending;
      if (!current || !current.waitingForDecision) {
        return false;
      }
      if (current.repeatTimer) {
        clearTimeout(current.repeatTimer);
      }
      // A page that cannot answer a repeated quit is not allowed to keep the
      // app alive: the user asked twice.
      current.repeatTimer = setTimeout(() => {
        if (pending?.requestId === current.requestId) {
          finish(true);
        }
      }, current.repeatTimeoutMs);
      try {
        notify(current.requestId);
      } catch {
        finish(true);
      }
      return true;
    },
    receiveResponse(payload: unknown): void {
      const response = parseQuitConfirmationResponse(payload);
      if (!response || pending == null || response.requestId !== pending.requestId) {
        return;
      }
      if (response.phase === "decision") {
        finish(response.allow);
        return;
      }
      if (pending.readyTimer) {
        clearTimeout(pending.readyTimer);
        pending.readyTimer = null;
      }
      if (response.runningCount <= 0 && pending.presentation === "native") {
        finish(true);
        return;
      }
      pending.waitingForDecision = true;
      if (pending.presentation === "native") {
        presentNativeSheet(pending, response.chats);
      }
    },
    askRenderer(input): Promise<boolean> {
      if (allowed) {
        return Promise.resolve(true);
      }
      if (inFlight) {
        return inFlight;
      }
      if (!input.isRendererAvailable()) {
        return Promise.resolve(true);
      }

      inFlight = new Promise<boolean>((resolve) => {
        const requestId = createRequestId();
        const presentation = input.presentation ?? "in-app";
        pending = {
          requestId,
          presentation,
          presentNativeConfirmation: input.presentNativeConfirmation,
          withdraw: input.withdraw,
          repeatTimeoutMs: input.repeatTimeoutMs ?? DEFAULT_REPEAT_TIMEOUT_MS,
          waitingForDecision: false,
          readyTimer: setTimeout(() => {
            if (pending?.requestId === requestId && !pending.waitingForDecision) {
              finish(true);
            }
          }, input.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS),
          repeatTimer: null,
          resolve: (allow) => {
            inFlight = null;
            resolve(allow);
          },
        };
        try {
          input.send({ requestId, presentation });
        } catch {
          finish(true);
        }
      });
      return inFlight;
    },
  };
}
