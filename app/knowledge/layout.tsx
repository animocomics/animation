import { redirect } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { AppProvider } from "@/lib/app-context";
import { getCurrentUser } from "@/lib/server/auth";
import { getProviderStatus } from "@/lib/server/provider-config";
import { canUseKnowledge } from "@/lib/server/role-access";

export default async function KnowledgeLayout({ children }: { children: React.ReactNode }) {
  const user = await getCurrentUser();
  if (!user) redirect("/login?next=%2Fknowledge");
  if (!canUseKnowledge(user.role)) redirect("/");

  return (
    <AppProvider initialUser={user} initialProvider={await getProviderStatus(user.role === "admin")}>
      <AppShell>{children}</AppShell>
    </AppProvider>
  );
}
