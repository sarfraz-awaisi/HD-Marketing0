// Property pictures are made smaller in the browser before they are sent: at
// most 1600 pixels a side (plenty for a full screen), plus a small copy for
// the cards in the property list, so a list never loads full pictures. JPEG,
// because agents also share these pictures outside the CRM.
const FULL = { longest: 1600, quality: 0.8 };
const SMALL = { longest: 640, quality: 0.75 };

function draw(image, { longest, quality }) {
  const scale = Math.min(1, longest / Math.max(image.width, image.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.width * scale));
  canvas.height = Math.max(1, Math.round(image.height * scale));
  const context = canvas.getContext("2d");
  // JPEG has no transparency: a see-through PNG gets a white background.
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.imageSmoothingQuality = "high";
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve) =>
    canvas.toBlob(resolve, "image/jpeg", quality),
  );
}

// { file, small }. A picture this would hardly make smaller is sent as it is,
// to keep its quality. One this browser cannot read is too, without a small
// copy; the server then checks it like any other upload.
export async function shrinkPhoto(file) {
  let image;
  try {
    // Phones store some pictures sideways with a note to turn them.
    image = await createImageBitmap(file, { imageOrientation: "from-image" });
    const full = await draw(image, FULL);
    const small = await draw(image, SMALL);
    const jpeg = (blob) =>
      new File([blob], file.name.replace(/\.\w+$/, "") + ".jpg", {
        type: "image/jpeg",
      });
    return {
      file: full && full.size < file.size * 0.8 ? jpeg(full) : file,
      small: small ? jpeg(small) : null,
    };
  } catch {
    return { file, small: null };
  } finally {
    image?.close?.();
  }
}

export async function photoForm(picture) {
  const { file, small } = await shrinkPhoto(picture);
  const body = new FormData();
  body.append("file", file);
  if (small) body.append("small", small);
  return body;
}
