import { redirect } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { AppProvider } from "@/lib/app-context";
import { getCurrentUser } from "@/lib/server/auth";
import { landingPathForRole } from "@/lib/server/role-access";
import { getProviderStatus } from "@/lib/server/provider-config";

export default async function WorkspaceLayout({ children }: { children: React.ReactNode }) {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  if (user.role !== "teacher") redirect(landingPathForRole(user.role));
  return (
    <AppProvider initialUser={user} initialProvider={await getProviderStatus(false)}>
      <AppShell>{children}</AppShell>
    </AppProvider>
  );
}
