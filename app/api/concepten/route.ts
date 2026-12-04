import { promises as fs } from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

/**
 * Concepten op de server: `concepten/concepten.json`. Op Heimdall is die map
 * in de container gekoppeld (compose.yaml), zodat een nieuw concept zonder
 * rebuild zichtbaar is. Alleen lezen; de configurator laadt ze via het
 * opslaan-venster.
 */
export async function GET() {
  const dir = process.env.CONCEPTEN_DIR ?? path.join(process.cwd(), "concepten");
  let concepten: unknown = [];
  try {
    concepten = JSON.parse(await fs.readFile(path.join(dir, "concepten.json"), "utf8"));
  } catch {
    // Geen bestand of ongeldige JSON: lege lijst.
  }
  return NextResponse.json(Array.isArray(concepten) ? concepten : [], {
    headers: { "Cache-Control": "no-store" },
  });
}
