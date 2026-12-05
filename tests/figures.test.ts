import { expect, test } from "vite-plus/test";
import { sameDrawing } from "../src/core.ts";

test("figures: a box cut again over mostly the same part of the page is the same drawing", () => {
  expect(sameDrawing([548, 10, 923, 126], [560, 12, 918, 123])).toBe(true); // a better box for it
  expect(sameDrawing([0, 0, 500, 100], [0, 500, 500, 600])).toBe(false); // another one, further down
  expect(sameDrawing([0, 0, 500, 500], [400, 400, 900, 900])).toBe(false); // touching at a corner
  expect(sameDrawing([100, 100, 200, 200], [0, 0, 1000, 1000])).toBe(true); // inside a larger box
});
