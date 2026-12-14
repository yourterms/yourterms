import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, test } from "vitest";
import { keyedQueue } from "./queue.ts";

// V8's collector, so a test can see what the queue still holds.
setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

/** A promise and the function that resolves it. */
function gate(): { done: Promise<void>; open: () => void } {
  let open = () => {};
  const done = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { done, open };
}

describe("keyedQueue", () => {
  test("runs a key's work in turn, after a failure too, while another key runs beside it", async () => {
    const queue = keyedQueue();
    const order: string[] = [];
    const first = gate();
    const a1 = queue("a", async () => {
      order.push("a1 started");
      await first.done;
      order.push("a1 ended");
      throw new Error("a1 failed");
    });
    const a2 = queue("a", async () => {
      order.push("a2");
      return "a2";
    });
    const b1 = queue("b", async () => {
      order.push("b1");
      return "b1";
    });
    await b1;
    first.open();
    await expect(a1).rejects.toThrow("a1 failed");
    expect(await a2).toBe("a2");
    expect(order).toEqual(["a1 started", "b1", "a1 ended", "a2"]);
  });

  // The queue kept the last work of every key it was given, so a long-lived runner's queues grew
  // with its agents and chats.
  test("keeps nothing of a key once its last work settled", async () => {
    const queue = keyedQueue();
    let held: WeakRef<object> | undefined;
    await queue("a", async () => {
      const result = {};
      held = new WeakRef(result);
      return result;
    });
    await new Promise((resolve) => setImmediate(resolve));
    gc();
    expect(held?.deref()).toBeUndefined();
  });

  // Forgetting the key as an earlier work settles would let the next start beside one still running.
  test("work given after an earlier work settled still waits for the key's work that runs", async () => {
    const queue = keyedQueue();
    const order: string[] = [];
    const second = gate();
    const a1 = queue("a", async () => {
      order.push("a1");
    });
    const a2 = queue("a", async () => {
      order.push("a2 started");
      await second.done;
      order.push("a2 ended");
    });
    await a1;
    await new Promise((resolve) => setImmediate(resolve));
    const a3 = queue("a", async () => {
      order.push("a3");
    });
    await new Promise((resolve) => setImmediate(resolve));
    second.open();
    await Promise.all([a2, a3]);
    expect(order).toEqual(["a1", "a2 started", "a2 ended", "a3"]);
  });
});
