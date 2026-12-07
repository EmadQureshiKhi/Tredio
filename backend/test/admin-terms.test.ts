import { describe, expect, test } from "bun:test";
import { adminTermsEdit } from "../src/admin-terms";

// A reviewed candidate's listing binds the review's terms; terms an admin changes drop the review, so they
// must bind on the identifier's name alone (packages/sdk/src/terms.ts), or no signer would sign the listing.
const uber = { identifier: "equity:uber", keywords: ["Uber Technologies"], article: "Uber", ticker: "UBER", reviewRequestHash: "ab".repeat(32) };

describe("an admin's edit of a candidate's terms", () => {
  test("keywords that spell the trend's name, or are its ticker's cashtag, drop the review and bind", () => {
    expect(adminTermsEdit(uber, { keywords: ["Uber", "$UBER"] })).toEqual({ drop: true, wrong: [] });
  });

  test("a keyword that does not spell the name is named, so the approval is refused", () => {
    expect(adminTermsEdit(uber, { keywords: ["Uber", "rideshare", "$LYFT"] })).toEqual({ drop: true, wrong: ["rideshare", "$LYFT"] });
    expect(adminTermsEdit(uber, { keywords: ["Uber"], article: "Lyft" }).wrong).toEqual(["Lyft"]);
  });

  test("unchanged terms, or a candidate with no review, keep everything as it is", () => {
    expect(adminTermsEdit(uber, { keywords: ["Uber Technologies"] })).toEqual({ drop: false, wrong: [] });
    expect(adminTermsEdit(uber, {})).toEqual({ drop: false, wrong: [] });
    expect(adminTermsEdit({ ...uber, reviewRequestHash: null }, { keywords: ["anything"] })).toEqual({ drop: false, wrong: [] });
  });
});
