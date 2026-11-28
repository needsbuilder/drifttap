import { describe, expect, it } from "vitest";
import { inputFromEvent } from "../src/glasses/events";

describe("inputFromEvent", () => {
  it("maps the payloads the simulator sends", () => {
    expect(inputFromEvent({ sysEvent: { eventSource: 1 } as never })).toEqual({ type: "tap" });
    expect(inputFromEvent({ sysEvent: { eventType: 3 } })).toEqual({ type: "doubleTap" });
    expect(inputFromEvent({ textEvent: { eventType: 1 } })).toEqual({ type: "up" });
    expect(inputFromEvent({ textEvent: { eventType: 2 } })).toEqual({ type: "down" });
    expect(inputFromEvent({ menuItemClickEvent: { itemID: 2 } })).toEqual({ type: "menu", id: 2 });
  });

  it("ignores foreground, IMU and audio events", () => {
    expect(inputFromEvent({ sysEvent: { eventType: 4 } })).toBeNull();
    expect(inputFromEvent({ sysEvent: { eventType: 5 } })).toBeNull();
    expect(inputFromEvent({ sysEvent: { eventType: 8, imuData: { x: 0 } } })).toBeNull();
    expect(inputFromEvent({ sysEvent: { imuData: { x: 0 } } })).toBeNull();
    expect(inputFromEvent({ audioEvent: {} })).toBeNull();
    expect(inputFromEvent({})).toBeNull();
  });
});
