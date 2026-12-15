import { redirect } from "next/navigation";
import { LoginForm } from "@/components/login-form";
import { getCurrentUser } from "@/lib/server/auth";
import { landingPathForRole } from "@/lib/server/role-access";
import { shouldShowDemoAccounts } from "@/lib/server/login-config";

export const metadata = { title: "ورود به فضای کاری" };

/** A short, non-technical sentence per failure cause. */
const ERRORS: Record<string, string> = {
  bad: "نام کاربری یا رمز عبور درست نیست.",
  empty: "نام کاربری و رمز عبور را وارد کنید.",
  rate: "تلاش‌های ورود زیاد بوده است؛ چند دقیقه بعد دوباره تلاش کنید.",
};

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ e?: string; next?: string }>;
}) {
  const currentUser = await getCurrentUser();
  if (currentUser) redirect(landingPathForRole(currentUser.role));
  const { e, next } = await searchParams;
  // The sample teacher is the only seeded account advertised on the public page.
  const showDemoAccounts = shouldShowDemoAccounts();
  return <LoginForm showDemoAccounts={showDemoAccounts} initialError={e ? ERRORS[e] || ERRORS.bad : ""} next={next || "/"} />;
}
