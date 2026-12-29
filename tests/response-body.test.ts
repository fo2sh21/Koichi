import { describe, expect, test } from "bun:test";
import { GrowingBytes, readResponseBytes } from "../src/net/response-body.ts";

describe("GrowingBytes", () => {
  test("grows one buffer by doubling and returns the exact bytes appended", () => {
    const bytes = new GrowingBytes();
    for (let i = 0; i < 100_000; i++) {
      if (!bytes.append(new Uint8Array([i & 0xff]), 1024 * 1024)) throw new Error("append refused");
    }
    expect(bytes.length).toBe(100_000);
    expect(bytes.capacity).toBe(131_072);
    expect(bytes.bytes().byteLength).toBe(100_000);
    expect(bytes.bytes()[0]).toBe(0);
    expect(bytes.bytes()[99_999]).toBe(99_999 & 0xff);
    expect(bytes.toBuffer().byteLength).toBe(100_000);
  });

  test("refuses chunks past the limit without changing what is stored and caps growth at the limit", () => {
    const bytes = new GrowingBytes();
    expect(bytes.append(new Uint8Array([1, 2, 3]), 4)).toBe(true);
    expect(bytes.append(new Uint8Array([4, 5]), 4)).toBe(false);
    expect(bytes.length).toBe(3);
    expect([...bytes.bytes()]).toEqual([1, 2, 3]);
    expect(bytes.append(new Uint8Array([4]), 4)).toBe(true);
    expect(bytes.capacity).toBe(4);
    expect([...bytes.bytes()]).toEqual([1, 2, 3, 4]);

    const single = new GrowingBytes();
    expect(single.append(new Uint8Array(100), 100)).toBe(true);
    expect(single.capacity).toBe(100);
    expect(single.bytes().byteLength).toBe(100);
  });
});

describe("readResponseBytes", () => {
  test("reads a normal body and stops at the size cap while cancelling the source", async () => {
    const normal = await readResponseBytes(new Response("hello"), 64, 1_000);
    expect(new TextDecoder().decode(normal)).toBe("hello");

    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64).fill(0x61));
      },
      cancel() {
        cancelled = true;
      },
    });
    const capped = await readResponseBytes(new Response(endless), 200, 1_000);
    expect(capped.byteLength).toBe(200);
    expect(cancelled).toBe(true);
  });

  test("returns the bytes received so far and cancels a body that stops sending", async () => {
    let cancelled = false;
    const hanging = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
        },
        cancel() {
          cancelled = true;
        },
      }),
    );
    const started = Date.now();
    const partial = await readResponseBytes(hanging, 64, 50);
    expect([...partial]).toEqual([1, 2, 3]);
    expect(cancelled).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
