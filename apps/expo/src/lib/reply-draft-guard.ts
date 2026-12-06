import type { LeaveGuard } from "./navigation";

export type DraftChoice = "delete" | "save" | "keep";

export interface ReplyDraftPromptHost {
  showPrompt: (onChoose: (choice: DraftChoice) => void) => void;
  dismissPrompt: () => void;
  clearDraft: () => void;
  close: () => void;
  dispatch: (action: unknown) => void;
}

/**
 * Coordinates the Reply sheet's unsaved-draft confirmation across swipe-to-
 * dismiss (`usePreventRemove`), incoming links (`LeaveGuard.ask`), and Esc/⌘W
 * (`LeaveGuard.cancel`). Multiple close triggers while one prompt is visible
 * share the same decision rather than stacking action sheets.
 */
export function createReplyDraftGuardController(host: ReplyDraftPromptHost) {
  let leaving = false;
  let busy = false;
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

  function leave(choice: "delete" | "save", action?: unknown): void {
    if (choice === "delete") host.clearDraft();
    if (leaving) return;
    leaving = true;
    if (action !== undefined) host.dispatch(action);
    else host.close();
  }

  const leaveGuard: LeaveGuard = {
    ask: async () => {
      if (leaving) return true;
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
    setBusy: (value: boolean) => {
      busy = value;
    },
    markLeaving: () => {
      leaving = true;
    },
    isLeaving: () => leaving,
  };
}
