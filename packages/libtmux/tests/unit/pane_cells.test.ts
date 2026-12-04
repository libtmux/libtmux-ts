import { expect, test } from "bun:test";
import { parsePaneCells } from "../../src/_internal/operations/pane_cells.js";
import { logicalRefForHandle } from "../../src/_internal/runtime/live_handle.js";
import { UnsupportedCellCaptureError } from "../../src/errors.js";
import { createRichProjectedHarness } from "../support/selection_fixtures.js";

const header = "0\nG 1x1 (0/10)\n\tL 0 (0) flags=NONE[0] 1/1\n";
const cell =
  "\t\tC 0,0 data=(1,1,X) flags=NONE[0] attr=NONE[0] " +
  "fg=default[8] bg=default[8] us=default[8] link=NONE linkid=NONE\n";

test("a diagnostic cell parser refuses ambiguous links, out-of-order records and bad escapes", async () => {
  const { panes } = await createRichProjectedHarness();
  const target = logicalRefForHandle(panes.values[0]!);
  if (target.kind !== "pane") throw new Error("expected pane reference");
  const encoded = new TextEncoder();
  const parse = (records: string) => parsePaneCells(encoded.encode(records), target, 1);
  const parsed = await parse(header + cell);
  expect(parsed.rows[0]?.[0]).toMatchObject({
    glyph: "X",
    width: 1,
    link: { uri: "NONE", id: "NONE" },
  });
  await expect(parse(header + cell.replace("0,0", "0,1"))).rejects.toThrow(
    UnsupportedCellCaptureError,
  );
  await expect(parse(header + cell.replace("1,1,X", "1,1,\\X"))).rejects.toThrow(
    UnsupportedCellCaptureError,
  );
  await expect(
    parse(header + cell.replace("link=NONE", "link=https://example.invalid/ linkid=one")),
  ).rejects.toThrow(UnsupportedCellCaptureError);
  await expect(parse(header)).rejects.toThrow(UnsupportedCellCaptureError);
  await expect(parse(header.replace("1x1", "2x1") + cell)).rejects.toThrow(RangeError);
  await expect(parsePaneCells(new Uint8Array(8 * 1024 * 1024 + 1), target, 1)).rejects.toThrow(
    RangeError,
  );
});
