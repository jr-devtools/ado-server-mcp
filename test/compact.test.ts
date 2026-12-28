import { describe, expect, it } from "vitest";
import { compactReplacer } from "../src/tools/common.js";
import { iterationNodePath } from "../src/tools/testplan.js";

describe("compactReplacer", () => {
  it("drops descriptor and url from identity objects, keeps name, id and own fields", () => {
    const data = {
      fields: {
        "System.AssignedTo": { displayName: "Ann", uniqueName: "LAB\\ann", id: "u1", descriptor: "win.Uy0x", url: "https://x/_apis/Identities/u1", imageUrl: "https://x/img", _links: { avatar: {} } },
      },
      reviewers: [{ displayName: "Bob", uniqueName: "LAB\\bob", descriptor: "win.Uy0y", vote: 10 }],
      url: "https://x/_apis/wit/workItems/1",
    };
    const out = JSON.parse(JSON.stringify(data, compactReplacer));
    expect(out.fields["System.AssignedTo"]).toEqual({ displayName: "Ann", uniqueName: "LAB\\ann", id: "u1" });
    expect(out.reviewers[0]).toEqual({ displayName: "Bob", uniqueName: "LAB\\bob", vote: 10 });
    // Non-identity objects keep their url.
    expect(out.url).toBe("https://x/_apis/wit/workItems/1");
  });
});

describe("iterationNodePath", () => {
  it("maps an iteration path to its classification node", () => {
    expect(iterationNodePath("Alpha", "Alpha\\Sprint 1")).toBe("Alpha/_apis/wit/classificationnodes/iterations/Sprint%201");
    expect(iterationNodePath("Alpha", "Alpha/Release 2/Sprint 3")).toBe("Alpha/_apis/wit/classificationnodes/iterations/Release%202/Sprint%203");
    expect(iterationNodePath("Alpha", "Alpha")).toBe("Alpha/_apis/wit/classificationnodes/iterations");
  });
});
