import { redirect } from "next/navigation";
import { LoginForm } from "@/components/login-form";
import { getCurrentUser } from "@/lib/server/auth";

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
  if (await getCurrentUser()) redirect("/");
  const { e, next } = await searchParams;
  // One hint, the sample teacher, and nothing else: the other seeded accounts are never advertised
  // on a public login page. An operator who wants the hint gone entirely sets
  // NOMREH_HIDE_SAMPLE_ACCOUNT=1.
  const showDemoAccounts = process.env.NOMREH_HIDE_SAMPLE_ACCOUNT !== "1";
  return <LoginForm showDemoAccounts={showDemoAccounts} initialError={e ? ERRORS[e] || ERRORS.bad : ""} next={next || "/"} />;
}
