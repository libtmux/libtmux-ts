import { expect, test } from "bun:test";
import { qualifyPaneObservations } from "./pane-observations.js";

test("distinguishes echo, erased output, exit marks and redraw", async () => {
  const report = await qualifyPaneObservations();
  if (!("cases" in report)) {
    expect(report.refusal).toBe("VersionTooLowError");
    return;
  }
  expect(report.cases).toMatchObject({
    echoBeforeEnter: true,
    erasedOnScreen: true,
    erasedInStream: true,
    markedExitCode: 7,
    unmarkedTimedOut: true,
    redraw: true,
    reflow: true,
  });
  expect(report.dropped).toBe(0);
}, 30_000);
