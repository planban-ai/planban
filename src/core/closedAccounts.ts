/**
 * New online accounts are closed (owner decision, 23 December 2026). The web
 * page and the service's own pages say so in the same words.
 */
export const CLOSED_ACCOUNTS_URL = "https://planban.ai/docs/online-boards/#is-planban-still-supported";
export const CLOSED_ACCOUNTS_NOTE = "New online accounts are closed. Planban still works free on your computer, with no account.";

const NO_ACCOUNT = "No Planban online account matches this login, and new online accounts are closed. If your account uses another email address, log in with that one.";

/**
 * What Clerk's form says to someone with no account, by Clerk's error code:
 * an unknown email, an unknown GitHub account, and a sign-up that the
 * service's restricted mode refuses.
 */
export const CLERK_CLOSED_ERRORS = {
  form_identifier_not_found: NO_ACCOUNT,
  external_account_not_found: NO_ACCOUNT,
  sign_up_mode_restricted: NO_ACCOUNT,
} as const;
