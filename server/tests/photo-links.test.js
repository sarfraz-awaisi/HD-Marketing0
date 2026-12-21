import { describe, expect, it, vi } from "vitest";
import { cardLinks, photoLinks } from "../src/services/photoLinks.js";

const HOUR = 3600000;
function storage() {
  let n = 0;
  const sign = vi.fn(async (paths) => ({
    data: paths.map((path) => ({ signedUrl: `${path}?token=${++n}` })),
  }));
  return {
    sign,
    db: { storage: { from: () => ({ createSignedUrls: sign }) } },
  };
}

describe("property picture links", () => {
  it("keeps a link for 8 hours of its 12, then signs a new one", async () => {
    const { sign, db } = storage();
    expect((await photoLinks(db, ["a", "b"], 0)).data).toEqual([
      "a?token=1",
      "b?token=2",
    ]);
    expect((await photoLinks(db, ["b", "a"], 8 * HOUR - 1)).data).toEqual([
      "b?token=2",
      "a?token=1",
    ]);
    expect(sign).toHaveBeenCalledExactlyOnceWith(["a", "b"], 12 * 3600);
    expect((await photoLinks(db, ["a"], 8 * HOUR)).data).toEqual(["a?token=3"]);
  });
  it("signs only the pictures it has no link for", async () => {
    const { sign, db } = storage();
    await photoLinks(db, ["a"], 0);
    expect((await photoLinks(db, ["a", "new", "new"], 1)).data).toEqual([
      "a?token=1",
      "new?token=2",
      "new?token=2",
    ]);
    expect(sign).toHaveBeenLastCalledWith(["new"], 12 * 3600);
  });
  it("never keeps a failure or a missing file", async () => {
    const { sign, db } = storage();
    sign.mockResolvedValueOnce({ error: { message: "Unavailable" } });
    expect((await photoLinks(db, ["a"], 0)).error).toBeTruthy();
    sign.mockResolvedValueOnce({ data: [{ signedUrl: null, error: "gone" }] });
    expect((await photoLinks(db, ["a"], 0)).data).toEqual([null]);
    expect((await photoLinks(db, ["a"], 0)).data).toEqual(["a?token=1"]);
  });
  it("stays small, and one connection never sees another's links", async () => {
    const one = storage(),
      two = storage();
    const many = Array.from({ length: 4000 }, (_, i) => "p" + i);
    await photoLinks(one.db, many, 0);
    const more = await photoLinks(
      one.db,
      many.map((p) => "q" + p),
      1,
    );
    expect(more.data.every(Boolean)).toBe(true);
    await photoLinks(one.db, ["p0"], 2);
    expect(one.sign).toHaveBeenCalledTimes(3);
    await photoLinks(two.db, ["p0"], 2);
    expect(two.sign).toHaveBeenCalledTimes(1);
  });
  it("gives cards the small copy, or the picture itself when it has none", async () => {
    const { sign, db } = storage();
    sign.mockResolvedValueOnce({
      data: [
        { signedUrl: null, error: "not found" },
        { signedUrl: "b-small?" },
      ],
    });
    expect((await cardLinks(db, ["a", "b"])).data).toEqual([
      "a?token=1",
      "b-small?",
    ]);
    expect(sign.mock.calls.map(([paths]) => paths)).toEqual([
      ["a-small", "b-small"],
      ["a"],
    ]);
    sign.mockResolvedValue({ error: { message: "Unavailable" } });
    expect((await cardLinks(db, ["c"])).error).toBeTruthy();
  });
});
