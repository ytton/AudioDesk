import { describe, expect, it } from "vitest";
import { shortPackageItems } from "./modelOptions";

describe("shortPackageItems", () => {
  const labels = (names: string[], family?: string) => shortPackageItems(names.map((label) => ({ label })), family).map((item) => item.label);
  it("drops the family name and a repeated precision", () => {
    expect(labels(["Kokoro 82M Q8_0 GGUF · q8_0", "Kokoro 82M · f16"], "Kokoro 82M")).toEqual(["Q8_0 GGUF", "f16"]);
  });
  it("keeps full names when shortening would make two versions look the same", () => {
    expect(labels(["Demo Q8_0 · q8_0", "Q8_0 · q8_0"], "Demo")).toEqual(["Demo Q8_0 · q8_0", "Q8_0 · q8_0"]);
  });
});
