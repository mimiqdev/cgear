import { test } from "nsh/test";

import {
  deriveEnvVarFromName,
  detectPastedSecrets,
  ephemeralSecretFilePlaceholder,
  filledSecretRequestPlaceholder,
  hasAnySecretRemaining,
  isValidEnvVarName,
  redactSecretOccurrences,
  redactedPlaceholderForKind,
  savedSecretPlaceholderForName,
} from "./pastedSecretDetection";

function assertEq<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

test("detects OpenAI, Anthropic, GitHub, AWS, Slack, PEM, and Bearer secrets", () => {
  const openai = "sk-proj-" + "AbCdEfGhIjKlMnOpQrStUvWx9f2a";
  const anthropic = "sk-ant-" + "api03-1234567890abcdefghijklmnop";
  const ghp = "ghp_" + "1234567890ABCDEFGHIJKLMNOPQRSTuvwx";
  const ghPat = "github_pat_" + "11ABCDEFG_0123456789abcdef";
  const aws = "AKIA" + "0123456789ABCDEF";
  const slack = "xoxb-" + "123456789012-345678901234-abcdef";
  const bearer = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload";
  const pem = [
    "-----BEGIN RSA PRIVATE KEY-----",
    "MIIEowIBAAKCAQEAtestkeymaterial",
    "-----END RSA PRIVATE KEY-----",
  ].join("\n");

  const draft = [
    `openai=${openai}`,
    `anthropic=${anthropic}`,
    `gh=${ghp}`,
    `pat=${ghPat}`,
    `aws=${aws}`,
    `slack=${slack}`,
    `Authorization: Bearer ${bearer}`,
    pem,
  ].join("\n");

  const detected = detectPastedSecrets(draft);
  assertEq(detected.length, 8, "should detect all 8 secrets");
  assertEq(detected[0]!.kind, "openai_key", "first secret kind");
  assertEq(detected[0]!.suggestedEnvVar, "OPENAI_API_KEY", "openai env var");
  assertEq(detected[1]!.kind, "openai_key", "second secret kind");
  assertEq(detected[1]!.suggestedEnvVar, "ANTHROPIC_API_KEY", "anthropic env var");
  assertEq(detected[2]!.kind, "github_token", "ghp kind");
  assertEq(detected[3]!.kind, "github_pat", "github_pat kind");
  assertEq(detected[4]!.kind, "aws_access_key", "aws kind");
  assertEq(detected[5]!.kind, "slack_token", "slack kind");
  assertEq(detected[6]!.kind, "bearer_token", "bearer kind");
  assertEq(detected[6]!.value, bearer, "bearer captures token without prefix");
  assertEq(detected[7]!.kind, "private_key", "pem kind");
  assertEq(detected[7]!.preview, "PEM••••", "pem preview masked");
});

test("ignores ordinary text and already-redacted placeholders", () => {
  const safeText = [
    "Please update src/ui/SettingsDialog.tsx to use <REDACTED:openai_key>.",
    "Use [secret:GITHUB_TOKEN] in CI and avoid short words like sk-short or Bearer token.",
    "Example env var name: OPENAI_API_KEY=your_key_here",
  ].join("\n");

  assertEq(detectPastedSecrets(safeText).length, 0, "safe text produces no hits");
});

test("redacts occurrences using kind placeholders and saved secret names", () => {
  const key = "ghp_" + "99887766554433221100AABBCCDD";
  const bearer = "tok_" + "abcdefghijklmnopqrstuvwxyz123456";
  const draft = `token=${key} Authorization: Bearer ${bearer}`;
  const found = detectPastedSecrets(draft);
  assertEq(found.length, 2, "finds two secrets");

  const redacted = redactSecretOccurrences(draft, found, (s) =>
    redactedPlaceholderForKind(s.kind),
  );
  assertEq(
    redacted,
    "token=<REDACTED:github_token> Authorization: Bearer <REDACTED:bearer_token>",
    "kind redaction preserves surrounding text",
  );

  const named = redactSecretOccurrences(draft, [found[0]!], () =>
    savedSecretPlaceholderForName("GitHub Release Key"),
  );
  assertEq(
    named,
    `token=[secret:GITHUB_RELEASE_KEY] Authorization: Bearer ${bearer}`,
    "saved secret redaction replaces only targeted occurrence",
  );
});

test("deduplicates overlapping matches and derives valid env var names", () => {
  const innerKey = "sk-proj-" + "1234567890abcdefghijklmnop";
  const pemWithInner = [
    "-----BEGIN PRIVATE KEY-----",
    innerKey,
    "-----END PRIVATE KEY-----",
  ].join("\n");

  const found = detectPastedSecrets(pemWithInner);
  assertEq(found.length, 1, "PEM block suppresses inner overlap");
  assertEq(found[0]!.kind, "private_key", "outer PEM match wins");

  assertEq(deriveEnvVarFromName("OpenAI Prod Key"), "OPENAI_PROD_KEY", "derive env var");
  assertEq(deriveEnvVarFromName("123 key"), "_123_KEY", "leading digit prefixed");
  assertEq(isValidEnvVarName("OPENAI_API_KEY"), true, "valid env var");
  assertEq(isValidEnvVarName("bad-name"), false, "hyphen rejected");
  assertEq(isValidEnvVarName("9BAD"), false, "leading digit rejected");
  assertEq(
    ephemeralSecretFilePlaceholder("/tmp/cgear-secrets/secret-1.bin"),
    "[secret file: /tmp/cgear-secrets/secret-1.bin]",
    "ephemeral file placeholder",
  );
  assertEq(
    filledSecretRequestPlaceholder("API Token"),
    "[filled secret request: API Token]",
    "filled secret request placeholder",
  );

  const ghp = "ghp_" + "1234567890ABCDEFGHIJKLMNOPQRSTuvwx";
  const original = `token=${ghp}`;
  const detected = detectPastedSecrets(original);
  const shifted = `prefix ${original}`;
  assertEq(
    redactSecretOccurrences(shifted, detected, () => "<REDACTED>"),
    "prefix token=<REDACTED>",
    "reconciles shifted single secret match",
  );
  const mutated = `token=${ghp.slice(0, -4)}zzzz`;
  assertEq(
    redactSecretOccurrences(mutated, detected, () => "<REDACTED>"),
    mutated,
    "leaves mutated draft untouched",
  );
  const duplicated = `${ghp} and ${ghp}`;
  assertEq(
    redactSecretOccurrences(duplicated, detected, () => "<REDACTED>"),
    duplicated,
    "refuses to guess ambiguous duplicate at shifted offsets",
  );
  // Duplicate appended after the original span leaves a plaintext copy remaining.
  const appendedDuplicate = `${original} repeat=${ghp}`;
  const afterPartial = redactSecretOccurrences(appendedDuplicate, detected, () => "<REDACTED>");
  assertEq(
    hasAnySecretRemaining(afterPartial, detected),
    true,
    "detects remaining duplicate plaintext copy after redaction",
  );
  assertEq(
    hasAnySecretRemaining(
      redactSecretOccurrences(original, detected, () => "<REDACTED>"),
      detected,
    ),
    false,
    "reports clean redaction when no secret copy remains",
  );
});
