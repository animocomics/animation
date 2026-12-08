/** Saves a placeholder provider config, only for a throwaway data directory used by the pipeline tests. */
import { saveProviderConfig } from "../lib/server/provider-config";
import { getDb } from "../lib/server/db";

async function main() {
  const dir = process.env.NOMREH_DATA_DIR || "";
  if (!dir.startsWith("/tmp")) throw new Error("NOMREH_DATA_DIR must be a throwaway /tmp directory.");
  /* The route records who saved the connection; the placeholder needs a real account id. */
  const user = getDb().prepare("SELECT id FROM users ORDER BY created_at LIMIT 1").get() as { id: string } | undefined;
  if (!user) throw new Error("no user in that data directory; run tools/demo-data.ts first");
  await saveProviderConfig(
    {
      provider: (process.env.SEED_PROVIDER as never) || "openai",
      model: "nomreh-standin",
      apiKey: "sk-standin-0000000000000000000000000000",
    },
    user.id,
  );
  /* Kaya's host is a column, not an environment variable, so pointing the provider at the local
   * stand-in means writing it here. Only a plain-HTTP address on this machine is accepted by the
   * app at request time, which is exactly what a stand-in is and all it can ever be. */
  const host = process.env.SEED_EGRESS_HOST;
  if (host) {
    const { saveKayaEgress } = await import("../lib/server/kaya-egress-store");
    await saveKayaEgress({ bindAddress: "", host }, user.id);
    console.log(`egress host set to ${host}`);
  }
  console.log(`placeholder provider config saved: ${(process.env.SEED_PROVIDER as string) || "openai"} / nomreh-standin`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
