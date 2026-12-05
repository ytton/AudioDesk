import { describe, expect, it, beforeEach } from "vitest";
import {
  _resetFaultsForTest,
  beginOperation,
  closeFault,
  fingerprintOf,
  formatFaultCopy,
  reportFault,
  subscribeFaults,
} from "./faults";

describe("faults", () => {
  beforeEach(() => _resetFaultsForTest());

  it("merges repeats and does not reopen after close", () => {
    let open = false;
    let count = 0;
    const un = subscribeFaults((o, c) => {
      open = o;
      count = c?.count ?? 0;
    });
    reportFault({ message: "boom", stack: "a\nb" });
    expect(open).toBe(true);
    closeFault();
    expect(open).toBe(false);
    reportFault({ message: "boom", stack: "a\nb" });
    expect(open).toBe(false);
    expect(count).toBe(2);
    un();
  });

  it("opens again for a new independent failure after beginOperation", () => {
    let open = false;
    const un = subscribeFaults((o) => {
      open = o;
    });
    reportFault({ message: "first", stack: "x" });
    closeFault();
    beginOperation();
    reportFault({ message: "second", stack: "y" });
    expect(open).toBe(true);
    un();
  });

  it("reopens the same fingerprint after a new user operation", () => {
    let open = false;
    let count = 0;
    const un = subscribeFaults((o, c) => {
      open = o;
      count = c?.count ?? 0;
    });
    reportFault({ message: "boom", stack: "a" });
    closeFault();
    beginOperation();
    reportFault({ message: "boom", stack: "a" });
    expect(open).toBe(true);
    expect(count).toBe(2);
    un();
  });

  it("redacts secrets in copy text", () => {
    const rec = reportFault({ message: "fail", details: "Authorization: Bearer abc.def" });
    expect(formatFaultCopy(rec)).not.toMatch(/abc\.def/);
  });

  it("fingerprint ignores volatile line numbers", () => {
    const a = fingerprintOf("x", "at foo (http://localhost/app.js:12:3)");
    const b = fingerprintOf("x", "at foo (http://localhost/app.js:99:8)");
    expect(a).toBe(b);
  });
});
