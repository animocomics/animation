/** Whether the public login page should show its single sample teacher account. */
export function shouldShowDemoAccounts(env: Record<string, string | undefined> = process.env): boolean {
  // Keep the old singular name working for existing installations; the plural name is documented.
  return env.NOMREH_HIDE_DEMO_ACCOUNTS !== "1" && env.NOMREH_HIDE_SAMPLE_ACCOUNT !== "1";
}
