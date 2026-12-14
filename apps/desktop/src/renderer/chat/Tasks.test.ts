import type { TaskItem } from "@yourterms/protocol";
import { expect, test } from "vitest";
import { type TaskPage, withFirstPage, withOlderPage } from "./Tasks.tsx";

const task = (id: string, status: TaskItem["status"] = "completed") => ({
  turnId: "u",
  item: { type: "task", id, status } as TaskItem,
});
const ids = ({ tasks, next }: TaskPage) => [
  tasks.map(({ item }) => item.id),
  next,
];

// Show more under Finished reads the older ended work a page at a time.
test("an older page follows what shows, without a task twice, and brings its cursor", () => {
  const shown = { tasks: [task("r", "running"), task("e3")], next: "e3" };
  expect(
    ids(withOlderPage(shown, { tasks: [task("e3"), task("e2")], next: "e2" })),
  ).toEqual([["r", "e3", "e2"], "e2"]);
});

test("the first page read again keeps the older pages read and their cursor, and the task that dropped off it", () => {
  const shown = {
    tasks: [task("r", "running"), task("e3"), task("e2"), task("e1")],
    next: "e1",
  };
  // r ended and e3 dropped off the first page of two ended tasks.
  const first = { tasks: [task("r"), task("e4")], next: "e4" };
  expect(ids(withFirstPage(shown, first))).toEqual([
    ["r", "e4", "e3", "e2", "e1"],
    "e1",
  ]);
});

// Code review of the integration: a task older than the newest 100 finished stayed under Running,
// and Show more dropped its finished row as one already shown.
test("a running task that ends beyond the first page leaves Running: the tab starts again from the first page, and the older page brings it finished", () => {
  const statuses = ({ tasks }: TaskPage) =>
    tasks.map(({ item }) => [item.id, item.status]);
  const shown = { tasks: [task("e2"), task("old", "running")], next: "e2" };
  const first = withFirstPage(shown, {
    tasks: [task("e3"), task("e2")],
    next: "e2",
  });
  expect(statuses(first)).toEqual([
    ["e3", "completed"],
    ["e2", "completed"],
  ]);
  // Had the stale copy stayed, the finished one would replace it in the page's place.
  const older = withOlderPage(shown, {
    tasks: [task("old", "failed")],
    next: null,
  });
  expect(statuses(older)).toEqual([
    ["e2", "completed"],
    ["old", "failed"],
  ]);
});
