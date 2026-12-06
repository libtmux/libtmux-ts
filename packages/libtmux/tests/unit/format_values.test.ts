import { describe, expect, test } from "bun:test";
import { FORMAT_VALUE_TYPES, formatValueType } from "../../src/_generated/field_types.js";
import { WHERE_FIELDS_V1 } from "../../src/_generated/where_fields.js";
import {
  decodeFormatValue,
  encodeFormatValue,
  isFormatCriterionValue,
} from "../../src/_internal/codec/format_values.js";
import { isSafeInteger, safeInteger } from "../../src/common.js";

describe("safe integer proof", () => {
  test("authenticates only exact JavaScript integers", () => {
    expect(Number(safeInteger(42))).toBe(42);
    expect(isSafeInteger(-42)).toBe(true);
    for (const value of [1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      expect(isSafeInteger(value)).toBe(false);
      expect(() => safeInteger(value)).toThrow(/safe integer/u);
    }
  });
});

describe("decoding what tmux sends", () => {
  test("reads a number field as a number", () => {
    expect(decodeFormatValue("pane_pid", "2334787")).toBe(safeInteger(2_334_787));
    expect(decodeFormatValue("window_width", "0")).toBe(safeInteger(0));
    expect(decodeFormatValue("scroll_position", "-1")).toBe(safeInteger(-1));
  });

  test("reads a boolean field as a boolean", () => {
    expect(decodeFormatValue("pane_active", "1")).toBe(true);
    expect(decodeFormatValue("pane_active", "0")).toBe(false);
  });

  test("reads a time field as the instant it names", () => {
    expect(decodeFormatValue("session_created", "1786878571")).toEqual(new Date(1786878571000));
  });

  test("leaves string and identity fields exactly as tmux sent them", () => {
    expect(decodeFormatValue("pane_current_command", "zsh")).toBe("zsh");
    expect(String(decodeFormatValue("pane_id", "%0"))).toBe("%0");
    expect(String(decodeFormatValue("session_id", "$0"))).toBe("$0");
  });

  test("keeps an empty string field empty rather than absent", () => {
    expect(decodeFormatValue("config_files", "")).toBe("");
    expect(decodeFormatValue("pane_pid", "")).toBeNull();
    expect(decodeFormatValue("pane_active", "")).toBeNull();
  });

  test("answers null for a value the declared type disowns", () => {
    expect(decodeFormatValue("pane_pid", "not a pid")).toBeNull();
    expect(decodeFormatValue("pane_active", "2")).toBeNull();
    expect(decodeFormatValue("session_created", "nonsense")).toBeNull();
    expect(decodeFormatValue("pane_id", "@1")).toBeNull();
    expect(decodeFormatValue("session_id", "%1")).toBeNull();
    expect(decodeFormatValue("window_id", "$1")).toBeNull();
  });

  test("answers null for a time that has not happened", () => {
    expect(decodeFormatValue("session_last_attached", "0")).toBeNull();
  });

  test("refuses a number too large to be exact", () => {
    expect(decodeFormatValue("pane_pid", "9007199254740993")).toBeNull();
  });

  test("reads history counters through their unsigned C int range", () => {
    expect(decodeFormatValue("history_added", "4294967295")).toBe(safeInteger(4_294_967_295));
    expect(decodeFormatValue("history_collected", "0")).toBe(safeInteger(0));
    expect(decodeFormatValue("history_generation", null)).toBeNull();
  });

  test("keeps pane output generations exact throughout the unsigned 64-bit range", () => {
    for (const value of [0n, 9_007_199_254_740_993n, 18_446_744_073_709_551_615n]) {
      const wire = String(value);
      expect(decodeFormatValue("pane_output_generation", wire)).toBe(value);
      expect(isFormatCriterionValue("pane_output_generation", value)).toBe(true);
      expect(isFormatCriterionValue("pane_output_generation", wire)).toBe(true);
      expect(encodeFormatValue("pane_output_generation", value)).toBe(wire);
    }
    for (const value of ["", "01", "-0", "-1", "0x1", " 1", "1\n", "18446744073709551616"]) {
      expect(decodeFormatValue("pane_output_generation", value)).toBeNull();
      expect(isFormatCriterionValue("pane_output_generation", value)).toBe(false);
    }
    for (const value of [0, -1n, 18_446_744_073_709_551_616n]) {
      expect(isFormatCriterionValue("pane_output_generation", value)).toBe(false);
    }
  });

  test("refuses noncanonical integer text for numbers and times", () => {
    for (const value of ["01", "-0"]) {
      expect(decodeFormatValue("pane_pid", value)).toBeNull();
      expect(decodeFormatValue("session_created", value)).toBeNull();
    }
  });

  test("refuses a timestamp outside the Date range", () => {
    expect(decodeFormatValue("session_created", "8640000000000")).toEqual(
      new Date(8_640_000_000_000_000),
    );
    expect(decodeFormatValue("session_created", "8640000000001")).toBeNull();
    expect(isFormatCriterionValue("session_created", "8640000000000")).toBe(true);
    expect(isFormatCriterionValue("session_created", "-8640000000000")).toBe(true);
    expect(isFormatCriterionValue("session_created", "8640000000001")).toBe(false);
    expect(isFormatCriterionValue("session_created", "-8640000000001")).toBe(false);
  });

  test("passes through a field it has no declaration for", () => {
    expect(decodeFormatValue("not_a_tmux_field", "whatever")).toBe("whatever");
  });
});

describe("encoding what a caller writes", () => {
  test("publishes each criterion's decoded domain", () => {
    const mismatches: string[] = [];
    for (const [model, fields] of Object.entries(WHERE_FIELDS_V1)) {
      for (const field of fields) {
        const expected = formatValueType(field.token) ?? "string";
        if (field.domain !== expected) {
          mismatches.push(`${model}.${field.criteriaName}: ${field.domain} != ${expected}`);
        }
      }
    }
    expect(mismatches).toEqual([]);
  });

  test("spells a boolean the way tmux does", () => {
    expect(encodeFormatValue("pane_active", true)).toBe("1");
    expect(encodeFormatValue("pane_active", false)).toBe("0");
  });

  test("spells a number as its digits", () => {
    expect(encodeFormatValue("pane_pid", 2334787)).toBe("2334787");
  });

  test("spells an instant as the epoch seconds tmux reports", () => {
    expect(encodeFormatValue("session_created", new Date(1786878571000))).toBe("1786878571");
  });

  test("leaves a value already in wire form alone", () => {
    expect(encodeFormatValue("pane_active", "1")).toBe("1");
    expect(encodeFormatValue("pane_current_command", "zsh")).toBe("zsh");
    expect(encodeFormatValue("pane_pid", null)).toBeNull();
  });

  /**
   * The `where` types promise a text domain; this is what makes it a fact.
   *
   * `ScalarCriteria`'s text side is not a taste — it is the lexical shape this
   * function can emit for that kind of field. Raw numeric text cannot carry a
   * safe-range proof, so runtime validation still owns magnitude and canonical
   * spelling. An encoder value outside the lexical type breaks the contract.
   */
  test("emits only the text the where types admit, for every declared field", () => {
    const samples = {
      boolean: { shape: /^[01]$/u, values: [true, false] },
      number: { shape: /^-?\d+$/u, values: [0, -1, 1, 2_334_787, Number.MAX_SAFE_INTEGER] },
      "pane-id": { shape: /^%\d+$/u, values: ["%0", "%42"] },
      "session-id": { shape: /^\$\d+$/u, values: ["$0", "$42"] },
      time: {
        shape: /^\d+$/u,
        values: [new Date(0), new Date(1_700_000_000_000), new Date(2_000_000_000_000)],
      },
      uint64: {
        shape: /^\d+$/u,
        values: [0n, 9_007_199_254_740_993n, 18_446_744_073_709_551_615n],
      },
      "window-id": { shape: /^@\d+$/u, values: ["@0", "@42"] },
    };

    const offenders: string[] = [];
    for (const [token, type] of Object.entries(FORMAT_VALUE_TYPES)) {
      const { shape, values } = samples[type];
      for (const sample of values) {
        const encoded = encodeFormatValue(token, sample);
        if (typeof encoded !== "string" || !shape.test(encoded)) {
          offenders.push(`${token} (${type}): ${String(sample)} -> ${String(encoded)}`);
        }
      }
    }

    expect(offenders).toEqual([]);
  });

  test("round-trips every declared field through both directions", () => {
    const samples: Readonly<Record<string, string>> = {
      boolean: "1",
      number: "42",
      "pane-id": "%42",
      "session-id": "$42",
      time: "1786878571",
      uint64: "9007199254740993",
      "window-id": "@42",
    };
    for (const [token, type] of Object.entries(FORMAT_VALUE_TYPES)) {
      const wire = samples[type];
      expect(wire, `${type} has no sample`).toBeDefined();
      expect(encodeFormatValue(token, decodeFormatValue(token, wire!))).toBe(wire!);
    }
  });
});
