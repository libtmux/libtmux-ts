import { expect, test } from "bun:test";
import { SampledStability } from "../../src/_internal/operations/pane_wait.js";

function read(startedMonotonicMs: number, width = 40, text = "ready", process = "live") {
  return {
    startedMonotonicMs,
    completedMonotonicMs: startedMonotonicMs + 2,
    lines: [text],
    height: 8,
    width,
    process,
  };
}

test("samples the selected fields across an interval rather than output activity", () => {
  const text = new SampledStability("visible-text", 25);
  const geometry = new SampledStability("visible-text-and-geometry", 25);
  expect(text.observe(read(0))).toBe(0);
  expect(geometry.observe(read(0))).toBe(0);
  expect(text.observe(read(25, 30))).toBe(23);
  expect(geometry.observe(read(25, 30))).toBe(0);
  expect(text.observe(read(50, 30, "changed"))).toBe(0);
  expect(geometry.observe(read(50, 30, "changed"))).toBe(0);
  expect(geometry.observe(read(75, 30, "changed"))).toBe(23);
});

test("restarts the interval on source loss, a late sample and a new pane process", () => {
  const state = new SampledStability("visible-text", 25);
  state.observe(read(0));
  expect(state.observe(read(25))).toBe(23);
  expect(state.observe({ ...read(50), completedMonotonicMs: 120 })).toBe(0);
  expect(state.observe(read(145))).toBe(0);
  expect(state.observe(read(170))).toBe(23);
  expect(state.observe(read(250))).toBe(0);
  expect(state.observe(read(275, 40, "ready", "new"))).toBe(0);
  expect(state.observe(read(300, 40, "ready", "new"))).toBe(23);
  state.reset();
  expect(state.observe(read(325, 40, "ready", "new"))).toBe(0);
});
