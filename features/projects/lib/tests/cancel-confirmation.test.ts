// The project cancellation confirmation used by the project page and the
// project Kanban board: exact counts only when the server disclosed them,
// the generic text otherwise, and only the opaque token sent back.
import { describe, expect, it } from "vitest";
import {
  GENERIC_CANCEL_TEXT,
  cancelConfirmationInput,
  cancelConfirmationOf,
  cancelConfirmationText,
} from "../cancel-confirmation";

describe("cancelConfirmationOf", () => {
  it("reads exact counts and the token when disclosed", () => {
    const c = cancelConfirmationOf({
      needsConfirmation: true,
      openTasks: 2,
      openMilestones: 1,
      confirmationToken: "t1",
    });
    expect(c).toEqual({
      token: "t1",
      counts: { openTasks: 2, openMilestones: 1 },
    });
    expect(cancelConfirmationText(c!, "Synthetic Project")).toContain(
      "2 open or on-hold tasks and 1 open milestone",
    );
  });

  it("generic answers show no number at all", () => {
    const c = cancelConfirmationOf({
      needsConfirmation: true,
      unfinishedWork: true,
      confirmationToken: "t2",
    });
    expect(c).toEqual({ token: "t2", counts: null });
    const text = cancelConfirmationText(c!, "Synthetic Project");
    expect(text.startsWith(GENERIC_CANCEL_TEXT)).toBe(true);
    expect(text).not.toMatch(/\d/);
    expect(text).not.toContain("Synthetic Project");
  });

  it("half-disclosed or malformed counts fall back to the generic text", () => {
    for (const details of [
      { needsConfirmation: true, openTasks: 2, confirmationToken: "t" },
      {
        needsConfirmation: true,
        openTasks: -1,
        openMilestones: 0,
        confirmationToken: "t",
      },
      {
        needsConfirmation: true,
        openTasks: "2",
        openMilestones: 0,
        confirmationToken: "t",
      },
    ]) {
      expect(cancelConfirmationOf(details)?.counts).toBeNull();
    }
  });

  it("asks nothing without needsConfirmation or a token", () => {
    expect(cancelConfirmationOf(undefined)).toBeNull();
    expect(
      cancelConfirmationOf({
        openTasks: 1,
        openMilestones: 0,
        confirmationToken: "t",
      }),
    ).toBeNull();
    expect(
      cancelConfirmationOf({
        needsConfirmation: true,
        openTasks: 1,
        openMilestones: 0,
      }),
    ).toBeNull();
  });

  it("sends back only the token, never counts", () => {
    const c = cancelConfirmationOf({
      needsConfirmation: true,
      openTasks: 3,
      openMilestones: 0,
      confirmationToken: "tok",
    })!;
    expect(cancelConfirmationInput(c)).toEqual({
      cancellationConfirmation: "tok",
    });
  });
});
