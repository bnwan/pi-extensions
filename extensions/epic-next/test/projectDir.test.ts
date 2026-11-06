import { describe, expect, it } from "vitest";

import { resolveProjectDir } from "../src/projectDir";

describe("resolveProjectDir", () => {
  it("falls back to the default cwd when project_dir is omitted", () => {
    expect(resolveProjectDir({}, "/home/session")).toBe("/home/session");
  });

  it("falls back to the default cwd for whitespace-only or empty strings", () => {
    expect(resolveProjectDir({ project_dir: "" }, "/home/session")).toBe("/home/session");
    expect(resolveProjectDir({ project_dir: "   " }, "/home/session")).toBe("/home/session");
  });

  it("trims surrounding whitespace from an explicit path", () => {
    expect(resolveProjectDir({ project_dir: "  /Users/me/projects/markky " }, "/home/session")).toBe(
      "/Users/me/projects/markky",
    );
  });

  it("passes an explicit absolute path through verbatim (the cross-repo session case)", () => {
    expect(resolveProjectDir({ project_dir: "/Users/me/projects/markky" }, "/home/session")).toBe(
      "/Users/me/projects/markky",
    );
  });
});
