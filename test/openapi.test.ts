import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { OPENAPI_INFO, bookmarksRegistry } from "../src/bookmarks/operations.js";
import { openApiText } from "../src/pluggie/index.js";

const FILE = new URL("../openapi.json", import.meta.url);

describe("openapi.json", () => {
  const doc = bookmarksRegistry({} as never).openapi(OPENAPI_INFO);

  it("is OpenAPI 3.1 and lists every operation", () => {
    expect(doc).toMatchObject({ openapi: "3.1.0" });
    const paths = Object.keys(doc.paths as object);
    expect(paths).toEqual(["/bookmarks", "/bookmarks/{id}"]);
  });

  it("is current (run `npm run openapi:update` after changing an operation)", () => {
    const text = openApiText(doc);
    if (process.env.UPDATE_OPENAPI === "1") writeFileSync(FILE, text);
    expect(readFileSync(FILE, "utf8")).toBe(text);
  });
});
