// How the web page's sign-in looks (approved mockup section 5), set through
// Clerk's appearance and localization options.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CLERK_CLOSED_ERRORS } from "../src/core/closedAccounts";
import { CLERK_APPEARANCE, CLERK_LOCALIZATION } from "../src/web/clerkLook";
import { isFirstStep } from "../src/web/hostedScreens";
import { signInAddress } from "../src/web/webAccount";

test("Clerk's step titles stay visible, so the code step says where the code went", () => {
  const elements = CLERK_APPEARANCE.elements as Record<string, Record<string, unknown>>;
  assert.notEqual(elements.header?.display, "none");
  assert.notEqual(elements.headerTitle?.display, "none");
  assert.equal(CLERK_LOCALIZATION.signIn.start.title, "Log in");
  assert.equal(CLERK_LOCALIZATION.signIn.emailCode.title, "Check your email");
});

test("the sign-in offers no new account, and says why an unknown login is refused", () => {
  assert.ok(!("signUp" in CLERK_LOCALIZATION));
  assert.doesNotMatch(JSON.stringify(CLERK_LOCALIZATION), /sign up|create/i);
  for (const code of ["form_identifier_not_found", "external_account_not_found", "sign_up_mode_restricted"] as const) {
    assert.match(CLERK_LOCALIZATION.unstable__errors[code], /new online accounts are closed/);
    assert.equal(CLERK_LOCALIZATION.unstable__errors[code], CLERK_CLOSED_ERRORS[code]);
  }
});

test("a refused GitHub login comes back to this site's sign-in page, still knowing where the person was going", () => {
  const search = "?next=%2Fboards%2Fb1%23card%3Dc1&ended=1";
  assert.equal(signInAddress({ origin: "https://planban.example", search }), `https://planban.example/sign-in${search}`);
  for (const next of ["https://evil.example/", "//evil.example/", "/\\evil.example"]) {
    const address = new URL(signInAddress({ origin: "https://planban.example", search: `?next=${encodeURIComponent(next)}` }));
    assert.equal(address.origin + address.pathname, "https://planban.example/sign-in");
  }
  for (const fragment of ["", "#", "#/", "#/?sign_in_force_redirect_url=x"]) assert.equal(isFirstStep(fragment), true, `the notes show at "${fragment}"`);
  for (const fragment of ["#/factor-one", "#/sso-callback?x=1", "#/protect-check"]) assert.equal(isFirstStep(fragment), false);
});

test("Clerk's controls are styled through its appearance options, strongly enough to replace its own borders", () => {
  const elements = CLERK_APPEARANCE.elements as Record<string, Record<string, Record<string, unknown>>>;
  for (const name of ["socialButtonsBlockButton", "formFieldInput", "formButtonPrimary", "otpCodeFieldInput"]) {
    assert.ok(elements[name]?.["&&"], `${name} uses the doubled class`);
  }
  assert.equal(elements.otpCodeFieldInput!["&&"]!.width, "44px");
});
