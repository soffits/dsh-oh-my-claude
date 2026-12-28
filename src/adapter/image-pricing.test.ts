import { strict as assert } from "node:assert";
import { ClaudeCodeAdapter } from "./class.js";
import { imageTokens } from "./prompt.js";

assert.equal(imageTokens({ width: 280, height: 56 }), 20, "one token per 28 px patch");

assert.equal(imageTokens({ width: 29, height: 28 }), 2, "a part of a patch counts whole");

assert.equal(
  imageTokens({ width: 4000, height: 2000 }),
  imageTokens({ width: 2000, height: 1000 }),
  "an oversize image is priced as Claude sees it, scaled down",
);

assert.ok(imageTokens({}) > 0, "an image of unknown size still costs something");

const { priceImages } = ClaudeCodeAdapter.prototype.imageRequestPricing("claude-code", "opus");

const attachment = { attachmentId: "sha256:a", mediaType: "image/png", width: 280, height: 280 };

assert.deepEqual(
  priceImages([{ attachment }, { attachment, offloaded: true }]).map((p) => p.visualTokens),
  [100, 0],
  "one price per image, in order; an offloaded one is not sent",
);
