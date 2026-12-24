import { describe, expect, it } from "vitest";
import { placeMenu, tidyEntries } from "./contextMenu";

const item = (id: string) => ({ id, label: id });

describe("tidyEntries", () => {
  it("drops conditional entries and the separators they leave behind", () => {
    expect(tidyEntries(["separator", item("a"), "separator", false, "separator", "", item("b"), null, "separator"]))
      .toEqual([item("a"), "separator", item("b")]);
  });

  it("drops submenus without children", () => {
    expect(tidyEntries([{ ...item("send"), children: [] }])).toEqual([]);
  });
});

describe("placeMenu", () => {
  it("opens at the pointer when there is room, otherwise flips to the other side", () => {
    expect(placeMenu(100, 200, 800)).toBe(100);
    expect(placeMenu(700, 200, 800)).toBe(500);
  });

  it("stays inside the window when neither side fits", () => {
    expect(placeMenu(150, 280, 300)).toBe(8);
    expect(placeMenu(150, 400, 300)).toBe(8);
  });
});
