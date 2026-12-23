import { describe, expect, it } from "vitest";
import { MAX_FAVORITES, parseFavoriteIds } from "./favorites";

describe("parseFavoriteIds", () => {
  it("accepts valid scenario ID arrays and deduplicates entries", () => {
    expect(parseFavoriteIds('["xlm-payment","issued-asset-payment","xlm-payment"]'))
      .toEqual(new Set(["xlm-payment", "issued-asset-payment"]));
  });

  it.each(['"xlm-payment"', '{"xlm-payment":true}', "null", "not-json"])(
    "returns an empty set for non-array or invalid JSON input: %s",
    (stored) => {
      expect(parseFavoriteIds(stored)).toEqual(new Set());
    },
  );

  it("ignores invalid entries in mixed arrays", () => {
    expect(parseFavoriteIds(JSON.stringify([
      "xlm-payment",
      {},
      null,
      42,
      "Bad_ID",
      "",
      "x".repeat(65),
      "xlm-payment",
    ]))).toEqual(new Set(["xlm-payment"]));
  });

  it("caps accepted favorites and continues past invalid entries", () => {
    const storedIds = [
      ...Array.from({ length: 150 }, (_, index) => `scenario-${index}`),
      ...Array.from({ length: 5 }, () => null),
    ];

    expect(parseFavoriteIds(JSON.stringify(storedIds)).size).toBe(MAX_FAVORITES);
    expect(parseFavoriteIds(JSON.stringify([{}, "scenario-valid"]))).toEqual(new Set(["scenario-valid"]));
  });
});
