/**
 * Integer environment variable parsing, shared by the CLI and the MCP server
 *
 * @module utils/env
 */

/**
 * Parse integer from environment variable with validation
 *
 * @param key - Environment variable name
 * @param defaultValue - Default value if not set
 * @returns Parsed integer value
 * @throws {Error} If value is not a valid number
 */
export function parseIntEnv(key: string, defaultValue: number): number {
  const value = Bun.env[key];
  if (!value) return defaultValue;
  const parsed = parseInt(value, 10);
  if (isNaN(parsed)) {
    throw new Error(`Invalid value for ${key}: expected a number, got '${value}'`);
  }
  return parsed;
}

/**
 * Parse non-negative integer from environment variable with validation
 *
 * @param key - Environment variable name
 * @param defaultValue - Default value if not set
 * @returns Parsed non-negative integer value
 * @throws {Error} If value is not a valid number or is negative
 */
export function parseNonNegativeIntEnv(key: string, defaultValue: number): number {
  const value = parseIntEnv(key, defaultValue);
  if (value < 0) {
    throw new Error(`Invalid value for ${key}: expected a non-negative number, got '${value}'`);
  }
  return value;
}
