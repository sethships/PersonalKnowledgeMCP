/**
 * Environment variable parsing tests
 */

import { describe, it, expect, afterEach } from "bun:test";
import { parseIntEnv, parseNonNegativeIntEnv } from "../../../src/utils/env.js";

const KEY = "PK_MCP_TEST_INT_ENV";

describe("integer environment variables", () => {
  afterEach(() => {
    delete Bun.env[KEY];
  });

  it("should use the default when the variable is unset or empty", () => {
    expect(parseNonNegativeIntEnv(KEY, 500)).toBe(500);
    Bun.env[KEY] = "";
    expect(parseNonNegativeIntEnv(KEY, 500)).toBe(500);
  });

  it("should accept zero and positive values", () => {
    Bun.env[KEY] = "0";
    expect(parseNonNegativeIntEnv(KEY, 500)).toBe(0);
    Bun.env[KEY] = "1000";
    expect(parseNonNegativeIntEnv(KEY, 500)).toBe(1000);
  });

  it("should reject non-numeric and negative values", () => {
    Bun.env[KEY] = "abc";
    expect(() => parseNonNegativeIntEnv(KEY, 500)).toThrow(`Invalid value for ${KEY}`);
    Bun.env[KEY] = "-1";
    expect(() => parseNonNegativeIntEnv(KEY, 500)).toThrow("non-negative");
    expect(parseIntEnv(KEY, 500)).toBe(-1);
  });
});
