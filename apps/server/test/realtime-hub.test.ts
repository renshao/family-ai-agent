/** The realtime connection registry, with fake sockets (no network). */
import type { RealtimeEvent } from "@family-ai/shared";
import { describe, expect, it } from "vitest";
import { RealtimeHub, type RealtimeSocket } from "../src/realtime/hub.ts";

const CONVERSATION = "0190a000-0000-7000-8000-00000000c001";
const EVENT: RealtimeEvent = { type: "agent.typing", conversationId: CONVERSATION, parentMessageId: null, typing: true };

/** A fake socket recording what happens to it. */
function fakeSocket(readyState = 1) {
  const socket = {
    readyState,
    sent: [] as string[],
    pings: 0,
    terminated: false,
    send(data: string) {
      socket.sent.push(data);
    },
    ping() {
      socket.pings += 1;
    },
    close() {},
    terminate() {
      socket.terminated = true;
    },
  };
  return socket satisfies RealtimeSocket;
}

describe("RealtimeHub", () => {
  it("routes events only to the chosen members, on all their devices", () => {
    const hub = new RealtimeHub();
    const momPhone = fakeSocket();
    const momLaptop = fakeSocket();
    const kid = fakeSocket();
    hub.add("mom", momPhone);
    hub.add("mom", momLaptop);
    hub.add("kid", kid);

    hub.publishToUsers(["mom", "mom", "nobody"], EVENT);
    expect(momPhone.sent).toEqual([JSON.stringify(EVENT)]);
    expect(momLaptop.sent).toHaveLength(1);
    expect(kid.sent).toHaveLength(0);
    expect(hub.connectionCount("mom")).toBe(2);
  });

  it("skips sockets that are not open and forgets removed ones", () => {
    const hub = new RealtimeHub();
    const closing = fakeSocket(2);
    const open = fakeSocket();
    hub.add("mom", closing);
    hub.add("mom", open);
    hub.publishToUser("mom", EVENT);
    expect(closing.sent).toHaveLength(0);
    expect(open.sent).toHaveLength(1);

    hub.remove(open);
    hub.remove(closing);
    expect(hub.connectionCount()).toBe(0);
    hub.publishToUser("mom", EVENT);
    expect(open.sent).toHaveLength(1);
  });

  it("drops a socket whose send throws without affecting others", () => {
    const hub = new RealtimeHub();
    const broken = { ...fakeSocket(), send: () => { throw new Error("boom"); }, terminate: () => {} };
    const fine = fakeSocket();
    hub.add("mom", broken);
    hub.add("mom", fine);
    hub.publishToUser("mom", EVENT);
    expect(fine.sent).toHaveLength(1);
    expect(hub.connectionCount("mom")).toBe(1);
  });

  it("terminates sockets that miss a heartbeat", () => {
    const hub = new RealtimeHub();
    const alive = fakeSocket();
    const dead = fakeSocket();
    hub.add("mom", alive);
    hub.add("kid", dead);

    hub.sweep(); // both pinged
    expect(alive.pings).toBe(1);
    hub.markAlive(alive); // only one answers
    hub.sweep();
    expect(dead.terminated).toBe(true);
    expect(alive.terminated).toBe(false);
    expect(hub.connectionCount()).toBe(1);
  });

  it("tracks which conversation a device is viewing", () => {
    const hub = new RealtimeHub();
    const phone = fakeSocket();
    hub.add("mom", phone);
    expect(hub.isViewing("mom", CONVERSATION)).toBe(false);
    hub.setViewing(phone, CONVERSATION);
    expect(hub.isViewing("mom", CONVERSATION)).toBe(true);
    expect(hub.isViewing("kid", CONVERSATION)).toBe(false);
    hub.setViewing(phone, null);
    expect(hub.isViewing("mom", CONVERSATION)).toBe(false);
  });
});
