import { expect, it } from "vitest";
import { isShellUpdateFrame } from "./shell-events";

it("refreshes the remote execution views on snapshots and relevant events", () => {
  expect(isShellUpdateFrame('{"type":"snapshot","events":[]}')).toBe(true);
  expect(isShellUpdateFrame('{"type":"event","kind":"shell.approval_requested"}')).toBe(true);
  expect(isShellUpdateFrame('{"type":"event","kind":"agent.offline"}')).toBe(true);
  expect(isShellUpdateFrame('{"type":"event","kind":"model.exit"}')).toBe(false);
  expect(isShellUpdateFrame("null")).toBe(false);
  expect(isShellUpdateFrame("data:")).toBe(false);
});
