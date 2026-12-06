import type { LeaveGuard } from "./navigation";

export type DraftChoice = "delete" | "save" | "keep";

export interface ReplyDraftPromptHost {
  showPrompt: (onChoose: (choice: DraftChoice) => void) => void;
  dismissPrompt: () => void;
  clearDraft: () => void;
  close: () => void;
  dispatch: (action: unknown) => void;
  /** True while the Reply sheet still owns the focused route. */
  isFocused?: () => boolean;
}

/**
 * Coordinates the Reply sheet's unsaved-draft confirmation and send-vs-leave
 * synchronization across swipe-to-dismiss (`usePreventRemove`), incoming links
 * or notification taps (`LeaveGuard.ask`), and Esc/⌘W (`LeaveGuard.cancel`).
 *
 * - Multiple close triggers while one prompt is visible share one decision.
 * - While a send is in flight (`trackSend`), `LeaveGuard.ask` waits for the
 *   send to settle rather than racing a second close; if the send already
 *   closed the sheet, `ask` resolves `true` without prompting or popping twice.
 * - `closeAfterSend` closes the sheet at most once and only when the sheet
 *   still owns the route (`isFocused()`).
 */
export function createReplyDraftGuardController(host: ReplyDraftPromptHost) {
  let leaving = false;
  let closed = false;
  let busy = false;
  let inflightSend: Promise<void> | null = null;
  let prompt: { answer: Promise<DraftChoice>; resolve: (choice: DraftChoice) => void } | null =
    null;

  function askAboutDraft(): Promise<DraftChoice> {
    if (prompt) return prompt.answer;
    let resolve: (choice: DraftChoice) => void = () => {};
    const answer = new Promise<DraftChoice>((settle) => {
      resolve = (choice) => {
        if (prompt?.answer === answer) prompt = null;
        settle(choice);
      };
    });
    prompt = { answer, resolve };
    host.showPrompt(resolve);
    return answer;
  }

  function closeOnce(action?: unknown): void {
    if (closed) return;
    closed = true;
    if (action !== undefined) host.dispatch(action);
    else host.close();
  }

  function leave(choice: "delete" | "save", action?: unknown): void {
    if (choice === "delete") host.clearDraft();
    if (leaving) return;
    leaving = true;
    closeOnce(action);
  }

  /** Tracks an active send promise so `leaveGuard.ask()` waits for it to settle. */
  function trackSend<T>(task: Promise<T>): Promise<T> {
    busy = true;
    const settled = task.then(
      () => undefined,
      () => undefined,
    );
    inflightSend = settled;
    void settled.finally(() => {
      if (inflightSend === settled) {
        inflightSend = null;
        busy = false;
      }
    });
    return task;
  }

  /**
   * Closes the sheet once after send completes, skipping `close()` if another
   * route already took focus or the sheet already closed.
   */
  function closeAfterSend(): boolean {
    leaving = true;
    if (closed) return false;
    if (host.isFocused && !host.isFocused()) return false;
    closeOnce();
    return true;
  }

  const leaveGuard: LeaveGuard = {
    ask: async () => {
      if (leaving) return true;
      if (inflightSend) {
        await inflightSend;
        if (leaving) return true;
      }
      const choice = await askAboutDraft();
      if (choice === "keep") return false;
      leave(choice);
      return true;
    },
    cancel: () => {
      const open = prompt;
      if (!open) return false;
      host.dismissPrompt();
      open.resolve("keep");
      return true;
    },
  };

  function handlePreventRemove(action: unknown): void {
    if (leaving) {
      host.dispatch(action);
      return;
    }
    if (busy) return;
    void askAboutDraft().then((choice) => {
      if (choice !== "keep") leave(choice, action);
    });
  }

  return {
    askAboutDraft,
    leave,
    leaveGuard,
    handlePreventRemove,
    trackSend,
    closeAfterSend,
    setBusy: (value: boolean) => {
      busy = value;
    },
    markLeaving: () => {
      leaving = true;
    },
    isLeaving: () => leaving,
  };
}
