import { describe, it, expect } from "vitest";
import { isTaskParticipant } from "@/lib/tasks/access";

describe("who takes part in a task", () => {
  const task = { assigneeId: "a", createdById: "c", approverId: "p", collaboratorIds: ["x", "y"] };
  it("includes the assignee, creator, approver and every collaborator", () => {
    for (const u of ["a", "c", "p", "x", "y"]) expect(isTaskParticipant(task, u)).toBe(true);
  });
  it("leaves everyone else out", () => {
    expect(isTaskParticipant(task, "z")).toBe(false);
    expect(isTaskParticipant({ assigneeId: "a", createdById: null, collaboratorIds: null }, "x")).toBe(false);
  });
});
