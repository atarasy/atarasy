import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

export async function buildMemberWeb(environment: string): Promise<{ html: string; script: string }> {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(environment)) throw new Error("Invalid member Web environment name.");

  const result = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "../src/client/member.ts")],
    naming: "app.js",
    target: "browser",
    env: "disable",
    minify: true,
  });
  const script = result.outputs[0];
  if (!result.success || result.outputs.length !== 1 || !script) throw new Error("Could not build the member Web app.");
  const page = await Bun.file(resolve(import.meta.dir, "../src/client/member.html")).text();
  return { html: page.replace("__MEMBER_ENVIRONMENT__", environment), script: await script.text() };
}

if (import.meta.main) {
  const output = process.argv[2];
  if (!output) throw new Error("Provide the directory for the member Web assets.");
  const assets = await buildMemberWeb(process.env.ATARASY_MEMBER_WEB_ENVIRONMENT ?? "production");
  await mkdir(output, { recursive: true });
  await Bun.write(resolve(output, "index.html"), assets.html);
  await Bun.write(resolve(output, "app.js"), assets.script);
}
