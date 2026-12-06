import { describe, expect, it, vi } from "vitest";
import { createReplyDraftGuardController, type DraftChoice } from "./reply-draft-guard";

function setup(focused = true) {
  let pendingChoose: ((choice: DraftChoice) => void) | null = null;
  let isFocusedState = focused;
  const host = {
    showPrompt: vi.fn((onChoose: (choice: DraftChoice) => void) => {
      pendingChoose = onChoose;
    }),
    dismissPrompt: vi.fn(),
    clearDraft: vi.fn(),
    close: vi.fn(),
    dispatch: vi.fn(),
    isFocused: () => isFocusedState,
  };
  const controller = createReplyDraftGuardController(host);
  return {
    host,
    controller,
    setFocused: (value: boolean) => {
      isFocusedState = value;
    },
    choose: (choice: DraftChoice) => {
      const fn = pendingChoose;
      pendingChoose = null;
      fn?.(choice);
    },
  };
}

describe("reply draft LeaveGuard controller", () => {
  it("deletes draft and closes when LeaveGuard.ask receives Delete Draft", async () => {
    const { host, controller, choose } = setup();
    const pending = controller.leaveGuard.ask();
    expect(host.showPrompt).toHaveBeenCalledTimes(1);

    choose("delete");
    expect(await pending).toBe(true);
    expect(host.clearDraft).toHaveBeenCalledTimes(1);
    expect(host.close).toHaveBeenCalledTimes(1);
    expect(controller.isLeaving()).toBe(true);
  });

  it("keeps draft saved and closes when LeaveGuard.ask receives Save Draft", async () => {
    const { host, controller, choose } = setup();
    const pending = controller.leaveGuard.ask();
    choose("save");
    expect(await pending).toBe(true);
    expect(host.clearDraft).not.toHaveBeenCalled();
    expect(host.close).toHaveBeenCalledTimes(1);
  });

  it("stays open when Keep Editing is chosen and allows asking again later", async () => {
    const { host, controller, choose } = setup();
    const first = controller.leaveGuard.ask();
    choose("keep");
    expect(await first).toBe(false);
    expect(host.close).not.toHaveBeenCalled();
    expect(host.clearDraft).not.toHaveBeenCalled();

    const second = controller.leaveGuard.ask();
    expect(host.showPrompt).toHaveBeenCalledTimes(2);
    choose("save");
    expect(await second).toBe(true);
    expect(host.close).toHaveBeenCalledTimes(1);
  });

  it("coalesces concurrent dismiss triggers into one prompt", async () => {
    const { host, controller, choose } = setup();
    const action = { type: "GO_BACK" };
    controller.handlePreventRemove(action);
    const guardAsk = controller.leaveGuard.ask();
    expect(host.showPrompt).toHaveBeenCalledTimes(1);

    choose("save");
    expect(await guardAsk).toBe(true);
    // Only the first leave executes (dispatch from handlePreventRemove).
    expect(host.dispatch).toHaveBeenCalledWith(action);
    expect(host.close).not.toHaveBeenCalled();
  });

  it("dismisses an open prompt as Keep Editing on Esc/Cmd-W (LeaveGuard.cancel)", async () => {
    const { host, controller } = setup();
    expect(controller.leaveGuard.cancel()).toBe(false);

    const pending = controller.leaveGuard.ask();
    expect(controller.leaveGuard.cancel()).toBe(true);
    expect(host.dismissPrompt).toHaveBeenCalledTimes(1);
    expect(await pending).toBe(false);
    expect(host.close).not.toHaveBeenCalled();
  });

  it("ignores remove attempts while sending and passes through once already leaving", () => {
    const { host, controller } = setup();
    const action = { type: "POP" };

    controller.setBusy(true);
    controller.handlePreventRemove(action);
    expect(host.showPrompt).not.toHaveBeenCalled();
    expect(host.dispatch).not.toHaveBeenCalled();

    controller.markLeaving();
    controller.handlePreventRemove(action);
    expect(host.showPrompt).not.toHaveBeenCalled();
    expect(host.dispatch).toHaveBeenCalledWith(action);
  });

  it("waits for an in-flight send when a notification tap triggers leaveGuard.ask and closes exactly once", async () => {
    const { host, controller } = setup();
    let releaseSend: (() => void) | undefined;
    const sendPromise = new Promise<void>((resolve) => {
      releaseSend = resolve;
    }).then(() => {
      controller.closeAfterSend();
    });
    void controller.trackSend(sendPromise);

    // Notification tap arrives mid-send: must wait, must NOT open draft prompt.
    const askResult = controller.leaveGuard.ask();
    await Promise.resolve();
    expect(host.showPrompt).not.toHaveBeenCalled();
    expect(host.close).not.toHaveBeenCalled();

    releaseSend?.();
    expect(await askResult).toBe(true);
    expect(host.showPrompt).not.toHaveBeenCalled();
    expect(host.close).toHaveBeenCalledTimes(1);
    // Calling closeAfterSend again is a no-op.
    expect(controller.closeAfterSend()).toBe(false);
    expect(host.close).toHaveBeenCalledTimes(1);
  });

  it("prompts once if a deferred send fails while leaveGuard.ask is waiting, and skips close when unfocused", async () => {
    const { host, controller, choose, setFocused } = setup();
    let releaseSend: (() => void) | undefined;
    const sendPromise = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    void controller.trackSend(sendPromise);

    const askResult = controller.leaveGuard.ask();
    releaseSend?.();
    await vi.waitFor(() => expect(host.showPrompt).toHaveBeenCalledTimes(1));
    choose("save");
    expect(await askResult).toBe(true);
    expect(host.close).toHaveBeenCalledTimes(1);

    const unfocused = setup(false);
    expect(unfocused.controller.closeAfterSend()).toBe(false);
    expect(unfocused.host.close).not.toHaveBeenCalled();
    setFocused(false);
  });

  it("forwards intercepted goBack via dispatch when usePreventRemove catches leave() or closeAfterSend()", () => {
    const goBackAction = { type: "GO_BACK" };
    // Simulate React Navigation's usePreventRemove intercepting navigation.goBack()
    // and synchronously invoking handlePreventRemove(goBackAction).
    const saveCase = setup();
    saveCase.host.close.mockImplementation(() => {
      saveCase.controller.handlePreventRemove(goBackAction);
    });
    saveCase.controller.leave("save");
    expect(saveCase.host.close).toHaveBeenCalledTimes(1);
    expect(saveCase.host.dispatch).toHaveBeenCalledTimes(1);
    expect(saveCase.host.dispatch).toHaveBeenCalledWith(goBackAction);

    const sendCase = setup();
    sendCase.host.close.mockImplementation(() => {
      sendCase.controller.handlePreventRemove(goBackAction);
    });
    expect(sendCase.controller.closeAfterSend()).toBe(true);
    expect(sendCase.host.close).toHaveBeenCalledTimes(1);
    expect(sendCase.host.dispatch).toHaveBeenCalledTimes(1);
    expect(sendCase.host.dispatch).toHaveBeenCalledWith(goBackAction);
  });
});
