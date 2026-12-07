import { describe, expect, test } from "bun:test";
import { listingOf, liveListingOf } from "../src/identifiers";

// A topic that listed again: its first listing retired, its return live as `<base>.2`.
const trends = [
  { identifier: "person:donald-trump", status: "Retired", number: 31, index: 95.57 },
  { identifier: "person:donald-trump.2", status: "Active", number: 61, index: 91.39 },
  { identifier: "topic:old", status: "Retired", number: 5, index: 40 },
];

describe("finding a topic's listing", () => {
  test("a signal names the topic: its price is the live listing's, the base name or any version", () => {
    expect(liveListingOf(trends, "person:donald-trump")?.index).toBe(91.39);
    expect(liveListingOf(trends, "person:donald-trump.2")?.index).toBe(91.39);
    expect(liveListingOf(trends, "topic:old")).toBeNull();
    expect(liveListingOf(trends, "topic:none")).toBeNull();
  });

  test("a history asks for a listing: an exact one (retired too), else the topic's newest, a live one first", () => {
    expect(listingOf(trends, "person:donald-trump")?.number).toBe(31);
    expect(listingOf(trends, "person:donald-trump.3")?.number).toBe(61);
    expect(listingOf(trends, "topic:old")?.number).toBe(5);
    expect(listingOf(trends, "topic:none")).toBeNull();
  });
});
