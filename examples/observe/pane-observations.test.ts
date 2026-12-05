import { expect, test } from "bun:test";
import { qualifyPaneObservations } from "./pane-observations.js";

test("command echoes, erased output, command completion and redraw have distinct observations", async () => {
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
