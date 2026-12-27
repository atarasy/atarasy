import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildMemberWeb } from "./build-member-web.js";

const [targetName, valencePackage, apiArtifact, expectedApiFingerprint, output, ...extra] = process.argv.slice(2);
if ((targetName !== "production" && targetName !== "development") || !valencePackage || !apiArtifact || !output ||
    !expectedApiFingerprint || !/^[a-f0-9]{64}$/.test(expectedApiFingerprint) || extra.length) {
  throw new Error("Usage: build-member-web-release.ts <production|development> <reviewed Valence member package> <API artifact> <reviewed API fingerprint> <new output directory>");
}
const valence = resolve(valencePackage);
const api = resolve(apiArtifact);
const destination = resolve(output);
const configPath = join(valence, "config.ts");
const { targetNamed } = await import(pathToFileURL(join(valence, "deployment/targets.ts")).href);
const { supportedBunVersion } = await import(pathToFileURL(configPath).href);
const { verifyRuntimeArtifact, writeRuntimeManifest } = await import(pathToFileURL(join(valence, "runtime-artifact.ts")).href);
if (!supportedBunVersion(Bun.version)) throw new Error("A supported Bun runtime is required for this build.");
const target = targetNamed(targetName);
const identity = { id: target.deploymentID, environment: target.config.environment, origin: target.config.origin, epoch: 1 };
verifyRuntimeArtifact(api, identity, target.config, expectedApiFingerprint);

const scratch = await mkdtemp(join(tmpdir(), "atarasy-member-release-"));
try {
  const snapshot = join(scratch, "runtime");
  await mkdir(join(snapshot, "api"), { recursive: true });
  await mkdir(join(snapshot, "public"));
  const metadata = ["vercel.json", "package.json", ".vercelignore", "public/robots.txt"];
  for (const file of ["api/index.js", "runtime-manifest.json", ...metadata]) {
    await copyFile(join(api, file), join(snapshot, file));
  }
  verifyRuntimeArtifact(snapshot, identity, target.config, expectedApiFingerprint);

  const assets = await buildMemberWeb(target.config.environment);
  const entry = join(scratch, "entry.ts");
  await writeFile(entry, [
    'import api from "./runtime/api/index.js";',
    `import { memberWebEntry } from ${JSON.stringify(resolve(import.meta.dir, "../src/member-web-entry.ts"))};`,
    `import { supportedBunVersion } from ${JSON.stringify(configPath)};`,
    `export default memberWebEntry(api, ${JSON.stringify(target.config.origin)}, ${JSON.stringify(assets)}, () => supportedBunVersion(process.versions.bun));`,
  ].join("\n"));
  const result = await Bun.build({
    entrypoints: [entry],
    target: "bun",
    format: "esm",
    packages: "bundle",
    env: "disable",
    minify: { whitespace: true },
  });
  const bundle = result.outputs[0];
  if (!result.success || result.outputs.length !== 1 || !bundle) throw new Error("Could not build the combined member release.");

  await mkdir(destination);
  await mkdir(join(destination, "api"));
  await mkdir(join(destination, "public"));
  for (const file of metadata) await copyFile(join(snapshot, file), join(destination, file));
  await writeFile(join(destination, "api/index.js"), new Uint8Array(await bundle.arrayBuffer()));
  const fingerprint = writeRuntimeManifest(destination, identity, target.config);
  verifyRuntimeArtifact(destination, identity, target.config, fingerprint);
  console.log(`Member release ${fingerprint} (${targetName}, ${target.config.origin})`);
  console.log(`Source API artifact ${expectedApiFingerprint}; build Bun runtime ${Bun.version}`);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
