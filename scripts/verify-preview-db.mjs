import { previewTarget, verifyPreview } from "../lib/db/preview-identity.mjs";

async function run() {
  const target = previewTarget(process.env);
  const { PrismaClient } = await import("@prisma/client");
  const prisma = new PrismaClient({ datasourceUrl: target.runtimeUrl, log: [] });
  try {
    await verifyPreview(prisma, target.migrationRole);
  } finally {
    await prisma.$disconnect();
  }
}

run().then(() => console.log("PASS: staging runtime identity and restricted role checks only."))
  .catch(() => {
    // Connection errors can include credentials or endpoint identifiers.
    console.error("BLOCKED: staging configuration, connectivity or role checks failed.");
    process.exitCode = 1;
  });
