import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { photoForm, shrinkPhoto } from "../src/lib/shrinkPhoto";

// jsdom has no pictures, so the canvas is a stand-in that records what was
// drawn: 1 byte per 10 pixels. Real pictures were checked in Chrome.
let drawn, bitmap;
const picture = (size, name = "front.png", type = "image/png") =>
  new File([new Uint8Array(size)], name, { type });
beforeEach(() => {
  drawn = [];
  bitmap = { width: 4000, height: 3000, close: vi.fn() };
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(async () => bitmap),
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => ({ fillRect() {}, drawImage() {} }),
  );
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(
    function (done, type, quality) {
      drawn.push([this.width, this.height, type, quality]);
      done(
        new Blob([new Uint8Array((this.width * this.height) / 10)], { type }),
      );
    },
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("property pictures made smaller before uploading", () => {
  it("sends at most 2400 pixels a side, and a small copy for the cards", async () => {
    const original = picture(4000000);
    const { file, small } = await shrinkPhoto(original);
    expect(drawn).toEqual([
      [2400, 1800, "image/jpeg", 0.8],
      [640, 480, "image/jpeg", 0.75],
    ]);
    expect(file).toMatchObject({ name: "front.jpg", type: "image/jpeg" });
    expect(file.size).toBe(432000);
    expect(small.size).toBe(30720);
    expect(createImageBitmap).toHaveBeenCalledWith(original, {
      imageOrientation: "from-image",
    });
    expect(bitmap.close).toHaveBeenCalled();
  });
  it("never enlarges, and keeps a picture it would hardly make smaller", async () => {
    bitmap = { width: 2000, height: 1600 };
    const original = picture(350000);
    const { file, small } = await shrinkPhoto(original);
    expect(drawn.map(([w, h]) => [w, h])).toEqual([
      [2000, 1600],
      [640, 512],
    ]);
    expect(file).toBe(original);
    expect(small.size).toBe(32768);
  });
  it("never changes a small file, however many pixels it has", async () => {
    // Like a payment plan: 2980 pixels wide and only 133 KB.
    bitmap = { width: 2980, height: 632 };
    const original = picture(133000);
    const { file, small } = await shrinkPhoto(original);
    expect(file).toBe(original);
    expect(drawn.map(([w, h]) => [w, h])).toEqual([[640, 136]]);
    expect(small).toBeTruthy();
  });
  it("sends a picture this browser cannot read as it is", async () => {
    createImageBitmap.mockRejectedValue(new Error("unreadable"));
    const original = picture(10);
    expect(await shrinkPhoto(original)).toEqual({
      file: original,
      small: null,
    });
    const form = await photoForm(original);
    expect(form.get("file").name).toBe("front.png");
    expect(form.has("small")).toBe(false);
  });
  it("adds both copies to the upload", async () => {
    const form = await photoForm(picture(4000000));
    expect(form.get("file").size).toBe(432000);
    expect(form.get("small").size).toBe(30720);
  });
});
