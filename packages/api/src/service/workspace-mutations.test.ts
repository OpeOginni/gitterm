import { expect, test } from "bun:test";
import { sanitizeStopReasonDetail } from "./workspace-mutations";

test("sanitizeStopReasonDetail strips control chars/ANSI, redacts infra/secrets, and bounds length", () => {
  expect(sanitizeStopReasonDetail(null)).toBeNull();
  expect(sanitizeStopReasonDetail("   \n\t  ")).toBeNull();

  // Keeps ordinary diagnostic phrases readable.
  expect(sanitizeStopReasonDetail("Agent exited (out of memory, exit 137)")).toBe(
    "Agent exited (out of memory, exit 137)",
  );
  expect(sanitizeStopReasonDetail("\x1b[31mJavaScript heap out of memory\x1b[0m\nline 2")).toBe(
    "JavaScript heap out of memory line 2",
  );

  // Redacts ARNs, IPv4 addresses, URLs with query/credentials, and bearer/token values.
  const leaked =
    "Failed on 10.0.42.9 arn:aws:ec2:us-east-1:123456789012:instance/i-0abc https://user:pass@internal.host/v1?key=secret Bearer tok_abcdef1234567890";
  const cleaned = sanitizeStopReasonDetail(leaked)!;
  expect(cleaned).not.toContain("10.0.42.9");
  expect(cleaned).not.toContain("123456789012");
  expect(cleaned).not.toContain("user:pass");
  expect(cleaned).not.toContain("key=secret");
  expect(cleaned).not.toContain("tok_abcdef1234567890");

  // Caps at 160 characters.
  const long = "word ".repeat(60);
  const capped = sanitizeStopReasonDetail(long)!;
  expect(capped.length).toBeLessThanOrEqual(160);
  expect(capped.endsWith("…")).toBe(true);
});
