import { describe, expect, it } from "vitest";
import { stepsToXml } from "../src/tools/testplan.js";
import { filterDirectory } from "../src/tools/repos.js";

describe("stepsToXml", () => {
  it("sets last to the highest step id and escapes text", () => {
    const xml = stepsToXml("1. Open <b>page</b> & go|Sees \"it\"\n2. Click|");
    const ids = [...xml.matchAll(/<step id="(\d+)"/g)].map((m) => Number(m[1]));
    const last = Number(/last="(\d+)"/.exec(xml)![1]);
    expect(ids).toEqual([2, 3]);
    expect(last).toBe(Math.max(...ids));
    expect(xml).not.toContain("<b>");
    expect(xml).toContain("&amp;amp;");
  });
});

describe("filterDirectory", () => {
  it("normalises paths and depth", () => {
    const items = [{ path: "/" }, { path: "src/a", isFolder: true }, { path: "/src/a/b/" }, { path: "/src/a/b/c" }];
    expect(filterDirectory(items, "/", true, 2).map((i) => i.path)).toEqual(["/src/a"]);
    expect(filterDirectory(items, "src/a/", true, 1).map((i) => i.path)).toEqual(["/src/a/b"]);
  });
});
