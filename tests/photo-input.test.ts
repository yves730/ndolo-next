import { beforeAll, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import api from "../contracts/openapi.json";
import { apiValidator } from "./support/api-validator.mjs";

vi.mock("server-only", () => ({}));

import { parsePhotoId, parsePhotoOrder, parsePhotoUpload, PhotoMutationError } from "@/server/photo-input";

const MiB = 1024 * 1024;
const uploadLimit = 31 * MiB;
const fileLimit = 5 * MiB;
const encoder = new TextEncoder();
const fixtures: Record<string, Buffer> = {};

beforeAll(async () => {
  const image = (width: number, height: number) => sharp({
    create: { width, height, channels: 3, background: "#376b9d" },
  });
  fixtures.jpeg = await image(400, 600).jpeg().toBuffer();
  fixtures.png = await image(600, 400).png().toBuffer();
  fixtures.webp = await image(400, 400).webp().toBuffer();
  fixtures.maximum = await image(4000, 4000).png().toBuffer();
  fixtures.wide = await image(4001, 400).png().toBuffer();
  fixtures.tall = await image(400, 4001).png().toBuffer();
  fixtures.narrow = await image(399, 400).png().toBuffer();
  fixtures.short = await image(400, 399).png().toBuffer();
  fixtures.gif = await image(400, 400).gif().toBuffer();
  fixtures.oriented = await image(400, 600).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  fixtures.orientedInvalid = await image(399, 600).jpeg().withMetadata({ orientation: 6 }).toBuffer();
});

function request(body: BodyInit | null, type = "application/json") {
  return new Request("http://localhost/api/v1/profile/photos", {
    method: "POST", headers: { "Content-Type": type }, body,
  });
}

function upload(buffers: Buffer[], type = "image/jpeg", name = "photo.jpg") {
  const form = new FormData();
  for (const buffer of buffers) form.append("photos[]", new Blob([new Uint8Array(buffer)], { type }), name);
  return new Request("http://localhost/api/v1/profile/photos", { method: "POST", body: form });
}

function streamed(chunks: Uint8Array[], type: string, length?: string) {
  let index = 0;
  const read = vi.fn(async () => index < chunks.length
    ? { done: false, value: chunks[index++] }
    : { done: true, value: undefined });
  const cancel = vi.fn(async () => {});
  const releaseLock = vi.fn();
  const getReader = vi.fn(() => ({ read, cancel, releaseLock }));
  const incoming = {
    headers: new Headers({ "Content-Type": type, ...(length === undefined ? {} : { "Content-Length": length }) }),
    body: { getReader },
  } as unknown as Request;
  return { incoming, read, cancel, releaseLock, getReader };
}

async function invalid(promise: Promise<unknown>, status: number, field?: string) {
  const error = await promise.then(() => undefined, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(PhotoMutationError);
  expect(error).toMatchObject({ status, body: { message: expect.any(String) } });
  if (field) expect((error as PhotoMutationError).body.errors).toMatchObject({ [field]: [expect.any(String)] });
}

describe("photo upload transport bounds", () => {
  it.each([undefined, "application/json", "image/jpeg", "multipart/form-datax"])(
    "rejects unsupported content type %s without reading", async (type) => {
      const stream = streamed([], type ?? "");
      if (type === undefined) stream.incoming.headers.delete("Content-Type");
      await invalid(parsePhotoUpload(stream.incoming), 415);
      expect(stream.getReader).not.toHaveBeenCalled();
    },
  );

  it("rejects Content-Length above 31 MiB before opening the stream", async () => {
    const stream = streamed([], "multipart/form-data; boundary=test", String(uploadLimit + 1));
    await invalid(parsePhotoUpload(stream.incoming), 413);
    expect(stream.getReader).not.toHaveBeenCalled();
  });

  it.each([undefined, "1", String(uploadLimit)])("stops at the first overflowing chunk with length %s", async (length) => {
    const stream = streamed([new Uint8Array(uploadLimit), new Uint8Array(1), new Uint8Array(1)],
      "multipart/form-data; boundary=test", length);
    await invalid(parsePhotoUpload(stream.incoming), 413);
    expect(stream.read).toHaveBeenCalledTimes(2);
    expect(stream.cancel).toHaveBeenCalledOnce();
    expect(stream.releaseLock).toHaveBeenCalledOnce();
  });

  it.each([undefined, String(uploadLimit)])("allows exactly 31 MiB through to multipart validation with length %s", async (length) => {
    // Invalid multipart at the inclusive byte limit must be 400, not 413.
    const stream = streamed([new Uint8Array(uploadLimit)], "multipart/form-data; boundary=test", length);
    await invalid(parsePhotoUpload(stream.incoming), 400);
    expect(stream.read).toHaveBeenCalledTimes(2);
    expect(stream.cancel).not.toHaveBeenCalled();
    expect(stream.releaseLock).toHaveBeenCalledOnce();
  });

  it("preserves 413 if cancellation fails", async () => {
    const stream = streamed([new Uint8Array(uploadLimit + 1)], "multipart/form-data; boundary=test");
    stream.cancel.mockRejectedValueOnce(new Error("private cancellation failure"));
    await invalid(parsePhotoUpload(stream.incoming), 413);
    expect(stream.releaseLock).toHaveBeenCalledOnce();
  });

  it.each(["multipart/form-data", "multipart/form-data; boundary=", "multipart/form-data; boundary=wrong"])(
    "rejects malformed boundary %s", async (type) => {
      await invalid(parsePhotoUpload(request("--actual\r\ninvalid\r\n--actual--\r\n", type)), 400);
    },
  );

  it("rejects a missing multipart body", async () => {
    await invalid(parsePhotoUpload(request(null, "multipart/form-data; boundary=test")), 400);
  });

  it.each(["multipart/form-data; boundary=test", "application/json"])("maps stream failure to 400 for %s and unlocks", async (type) => {
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error("private stream failure")); } });
    const incoming = { headers: new Headers({ "Content-Type": type }), body } as Request;
    await invalid(type.startsWith("multipart") ? parsePhotoUpload(incoming) : parsePhotoOrder(incoming), 400);
    expect(body.locked).toBe(false);
  });
});

describe("photo upload fields and image bytes", () => {
  it.each([1, 6])("accepts %i files and preserves their bytes and order", async (count) => {
    const buffers = Array.from({ length: count }, (_, index) => [fixtures.jpeg, fixtures.png, fixtures.webp][index % 3]);
    expect(await parsePhotoUpload(upload(buffers))).toEqual(buffers.map((buffer) => ({ data: buffer.toString("base64") })));
  });

  it.each([0, 7])("rejects %i files", async (count) => {
    await invalid(parsePhotoUpload(upload(Array(count).fill(fixtures.jpeg))), 422, "photos");
  });

  it.each(["photos", "photos[0]", "photo", "user_id"])("rejects unexpected multipart field %s beside a valid file", async (key) => {
    const form = new FormData();
    form.append("photos[]", new Blob([new Uint8Array(fixtures.jpeg)]), "valid.jpg");
    form.append(key, "1");
    await invalid(parsePhotoUpload(new Request("http://localhost/", { method: "POST", body: form })), 422, "photos");
  });

  it("rejects text parts even when another photos[] part is a valid file", async () => {
    const form = new FormData();
    form.append("photos[]", new Blob([new Uint8Array(fixtures.jpeg)]), "valid.jpg");
    form.append("photos[]", fixtures.jpeg.toString("base64"));
    await invalid(parsePhotoUpload(new Request("http://localhost/", { method: "POST", body: form })), 422, "photos");
  });

  it("accepts exactly 5 MiB per file", async () => {
    const padded = Buffer.alloc(fileLimit);
    fixtures.jpeg.copy(padded);
    expect(await parsePhotoUpload(upload([padded]))).toEqual([{ data: padded.toString("base64") }]);
  });

  it.each([0, fileLimit + 1])("rejects %i file bytes before image decoding", async (size) => {
    await invalid(parsePhotoUpload(upload([Buffer.alloc(size)])), 422, "photos");
  });

  it.each(["jpeg", "png", "webp"])("accepts actual %s despite a misleading MIME and filename", async (format) => {
    expect(await parsePhotoUpload(upload([fixtures[format]], "text/plain", "../../not-an-image.svg")))
      .toEqual([{ data: fixtures[format].toString("base64") }]);
  });

  it.each(["maximum", "oriented"])("accepts inclusive raw dimensions: %s", async (fixture) => {
    expect(await parsePhotoUpload(upload([fixtures[fixture]]))).toEqual([{ data: fixtures[fixture].toString("base64") }]);
  });

  it("retains raw EXIF-oriented dimensions rather than auto-rotating the input", async () => {
    expect(await sharp(fixtures.oriented).metadata()).toMatchObject({ width: 400, height: 600, orientation: 6 });
    await invalid(parsePhotoUpload(upload([fixtures.orientedInvalid])), 422, "photos");
  });

  it.each(["wide", "tall", "narrow", "short", "gif"])("rejects invalid dimensions or image format: %s", async (fixture) => {
    await invalid(parsePhotoUpload(upload([fixtures[fixture]])), 422, "photos");
  });

  it.each([
    ["SVG", '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"><rect width="400" height="400"/></svg>'],
    ["non-image", "not an image"],
    ["JPEG signature only", "\xff\xd8\xff"],
  ])("rejects %s bytes even when claimed as JPEG", async (_name, bytes) => {
    await invalid(parsePhotoUpload(upload([Buffer.from(bytes, "latin1")])), 422, "photos");
  });

  it("rejects a truncated PNG whose dimensions are readable but pixels cannot be decoded", async () => {
    const truncated = fixtures.png.subarray(0, Math.floor(fixtures.png.length / 2));
    expect(await sharp(truncated).metadata()).toMatchObject({ format: "png", width: 600, height: 400 });
    await expect(sharp(truncated).raw().toBuffer()).rejects.toThrow();
    await invalid(parsePhotoUpload(upload([truncated], "image/png", "valid.png")), 422, "photos");
  });
});

describe("photo path IDs", () => {
  it.each(["1", "42", String(Number.MAX_SAFE_INTEGER)])("accepts exact positive safe ID %s", (id) => {
    expect(parsePhotoId(id)).toBe(Number(id));
  });

  it.each(["", "0", "00", "01", "-1", "+1", "1.0", "1e2", "0x10", " 1", "1 ", "1garbage", "1/2",
    "1\n", "1\r", "1\r\n", "1\u2028", "1\u2029", "1\n2", "9007199254740992", "999999999999999999999999"])(
    "rejects non-exact or unsafe ID %j with the same 404", (id) => {
      let error: unknown;
      try { parsePhotoId(id); } catch (reason) { error = reason; }
      expect(error).toBeInstanceOf(PhotoMutationError);
      expect(error).toMatchObject({ status: 404, body: { success: false, message: expect.any(String) } });
    },
  );
});

describe("photo reorder input", () => {
  const parse = (body: unknown) => parsePhotoOrder(request(JSON.stringify(body)));

  it.each([[], [42], [6, 5, 4, 3, 2, Number.MAX_SAFE_INTEGER]].map((photo_ids) => ({ photo_ids })))("accepts distinct IDs $photo_ids without enforcing the service's full permutation", async ({ photo_ids }) => {
    expect(await parse({ photo_ids })).toEqual(photo_ids);
  });

  it.each([undefined, "text/plain", "application/jsonp", "application/problem+json"])("rejects reorder MIME %s", async (type) => {
    const stream = streamed([], type ?? "");
    if (type === undefined) stream.incoming.headers.delete("Content-Type");
    await invalid(parsePhotoOrder(stream.incoming), 415);
    expect(stream.getReader).not.toHaveBeenCalled();
  });

  it("accepts JSON media type case and parameters", async () => {
    expect(await parsePhotoOrder(request('{"photo_ids":[]}', "Application/JSON; charset=utf-8"))).toEqual([]);
  });

  it.each(["", "{", '{"photo_ids":[]} trailing', '{"photo_ids":[1,]}'])("rejects malformed JSON %j", async (body) => {
    await invalid(parsePhotoOrder(request(body)), 400);
  });

  it("rejects a missing body and invalid UTF-8 inside otherwise valid JSON", async () => {
    await invalid(parsePhotoOrder(request(null)), 400);
    const bytes = Buffer.concat([Buffer.from('{"photo_ids":[],"'), Buffer.from([0xff]), Buffer.from('":0}')]);
    await invalid(parsePhotoOrder(request(bytes)), 400);
  });

  it.each([null, [], 1, true, "text", {}, { photo_ids: [], extra: true }, { photoIds: [] }].map((body) => ({ body })))("requires only the photo_ids object member: $body", async ({ body }) => {
    await invalid(parse(body), 422, "photo_ids");
  });

  it.each([null, "1", 1, {}, [1, 1], [1, 2, 3, 4, 5, 6, 7], [0], [-1], [1.5], ["1"], [true], [null], [Number.MAX_SAFE_INTEGER + 1]].map((photo_ids) => ({ photo_ids })))(
    "rejects invalid photo_ids $photo_ids", async ({ photo_ids }) => { await invalid(parse({ photo_ids }), 422, "photo_ids"); },
  );

  it("accepts exactly 4096 JSON bytes and rejects streamed overflow even with a false length", async () => {
    const json = '{"photo_ids":[]}';
    const bytes = encoder.encode(json + " ".repeat(4096 - json.length));
    expect(await parsePhotoOrder(streamed([bytes], "application/json").incoming)).toEqual([]);
    const stream = streamed([bytes, new Uint8Array([32]), encoder.encode(json)], "application/json", "1");
    await invalid(parsePhotoOrder(stream.incoming), 413);
    expect(stream.read).toHaveBeenCalledTimes(2);
    expect(stream.cancel).toHaveBeenCalledOnce();
    expect(stream.releaseLock).toHaveBeenCalledOnce();
  });

  it("rejects declared JSON overflow without reading", async () => {
    const stream = streamed([], "application/json", "4097");
    await invalid(parsePhotoOrder(stream.incoming), 413);
    expect(stream.getReader).not.toHaveBeenCalled();
  });
});

describe("photo OpenAPI contracts", () => {
  const photo = {
    id: 1, url: "http://localhost/profile-photos/photo.jpg", thumbnailUrl: "http://localhost/profile-photos/thumb.jpg",
    isMain: true, order: 0, createdAt: "2026-12-29T12:00:00Z",
    thumbnail_url: "http://localhost/profile-photos/thumb.jpg", is_main: true,
  };
  const response = { success: true, message: "Photos updated", data: { photos: [photo], photo_count: 1 } };
  const validate = apiValidator(api.components.schemas.PhotosMutationResponse);

  it("validates complete, empty, six-photo and nullable projections", () => {
    for (const data of [response.data, { photos: [], photo_count: 0 },
      { photos: Array.from({ length: 6 }, (_, i) => ({ ...photo, id: i + 1, order: i, isMain: i === 0, is_main: i === 0 })), photo_count: 6 },
      { photos: [{ ...photo, thumbnailUrl: null, thumbnail_url: null, createdAt: null }], photo_count: 1 }]) {
      expect(validate({ ...response, data }), JSON.stringify(validate.errors)).toBe(true);
    }
  });

  it.each(["success", "message", "data"])("requires response field %s", (field) => {
    const copy: Record<string, unknown> = { ...response };
    delete copy[field];
    expect(validate(copy)).toBe(false);
  });

  it.each(["photos", "photo_count"])("requires data field %s", (field) => {
    const data: Record<string, unknown> = { ...response.data };
    delete data[field];
    expect(validate({ ...response, data })).toBe(false);
  });

  it.each(["id", "url", "thumbnailUrl", "isMain", "order", "createdAt", "thumbnail_url", "is_main"])(
    "requires photo field including legacy aliases: %s", (field) => {
      const copy: Record<string, unknown> = { ...photo };
      delete copy[field];
      expect(validate({ ...response, data: { photos: [copy], photo_count: 1 } })).toBe(false);
    },
  );

  it.each([{ thumbnail_url: 1 }, { is_main: "true" }, { isMain: null }, { id: 0 },
    { id: Number.MAX_SAFE_INTEGER + 1 }, { createdAt: "not-a-date" }, { physical_path: "/private/photo.jpg" }])(
    "rejects invalid photo properties %j", (changes) => {
      expect(validate({ ...response, data: { photos: [{ ...photo, ...changes }], photo_count: 1 } })).toBe(false);
    },
  );

  it("rejects false success, extra fields and out-of-range counts/collection sizes", () => {
    for (const example of [{ ...response, success: false }, { ...response, extra: true },
      { ...response, data: { ...response.data, extra: true } },
      ...[-1, 7, 1.5, "1"].map((photo_count) => ({ ...response, data: { photos: [photo], photo_count } })),
      { ...response, data: { photos: Array(7).fill(photo), photo_count: 6 } }]) {
      expect(validate(example), JSON.stringify(example)).toBe(false);
    }
  });

  it("keeps reorder schema shape constraints aligned with the parser, not ownership state", async () => {
    const validateOrder = apiValidator(api.components.schemas.PhotosReorderInput);
    for (const photo_ids of [[], [42], [6, 5, 4, 3, 2, Number.MAX_SAFE_INTEGER]]) {
      expect(validateOrder({ photo_ids }), JSON.stringify(validateOrder.errors)).toBe(true);
      expect(await parsePhotoOrder(request(JSON.stringify({ photo_ids })))).toEqual(photo_ids);
    }
    for (const body of [{}, { photo_ids: [], extra: true }, { photo_ids: [1, 1] }, { photo_ids: [0] },
      { photo_ids: ["1"] }, { photo_ids: [Number.MAX_SAFE_INTEGER + 1] }, { photo_ids: [1, 2, 3, 4, 5, 6, 7] }]) {
      expect(validateOrder(body), JSON.stringify(body)).toBe(false);
    }
  });
});
