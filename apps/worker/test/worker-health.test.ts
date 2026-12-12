import { describe, expect, it } from "vitest";
import { HEARTBEAT_SQL, workerId, writeHeartbeat } from "../src/index.js";
import type { Db } from "../src/hold.js";

describe("worker heartbeat (OTA-039)", () => {
  it("workerId prefers WORKER_ID, else hostname-pid", () => {
    expect(workerId({ WORKER_ID: " worker-a " } as NodeJS.ProcessEnv)).toBe("worker-a");
    expect(workerId({} as NodeJS.ProcessEnv)).toMatch(/-\d+$/);
  });

  it("writeHeartbeat upserts one row per worker and releases the client", async () => {
    const calls: Array<{ text: string; params?: unknown[] }> = [];
    let released = false;
    const db: Db = {
      connect: async () => ({
        query: async (text: string, params?: unknown[]) => {
          calls.push({ text, params });
          return { rows: [], rowCount: 1 };
        },
        release: () => { released = true; },
      }),
    };
    await writeHeartbeat(db, "worker-a");
    expect(calls).toHaveLength(1);
    expect(calls[0].text).toBe(HEARTBEAT_SQL);
    expect(calls[0].params).toEqual(["worker-a"]);
    expect(released).toBe(true);
  });
});
