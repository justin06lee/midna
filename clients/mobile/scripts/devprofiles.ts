/**
 * Development profiles for the app and its three Screen Time extensions, made
 * through the App Store Connect API for this Mac's Apple Development identity
 * and every registered iPhone, and installed. devbuild.sh signs each target
 * with its own ("midna <target> Development").
 *
 * The API can register the extensions' ids and turn on App Groups, but it has
 * no Family Controls and no app groups of its own: those are set once on the
 * developer site (docs/screen-time.md, "The development build"). Each profile
 * is checked for the two entitlements, and the run fails naming what is
 * missing where.
 *
 *   ASC_KEY_ID=… ASC_ISSUER_ID=… bun scripts/devprofiles.ts
 */
import { createHash, createPrivateKey, sign } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const env = (k: string) => process.env[k] || (console.error(`devprofiles: ${k} is not set`), process.exit(1));
const keyId = env("ASC_KEY_ID");
const issuer = env("ASC_ISSUER_ID");
const keyPath = process.env.ASC_KEY_PATH || join(homedir(), ".appstoreconnect/private_keys", `AuthKey_${keyId}.p8`);
const GROUP = "group.sh.midna.mobile";
export const TARGETS: Record<string, string> = {
  midna: "sh.midna.mobile",
  "focus-monitor": "sh.midna.mobile.focus-monitor",
  "focus-shield": "sh.midna.mobile.focus-shield",
  "focus-shield-action": "sh.midna.mobile.focus-shield-action",
};

function jwt(): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: "ES256", kid: keyId, typ: "JWT" })}.${b64({ iss: issuer, iat: now, exp: now + 600, aud: "appstoreconnect-v1" })}`;
  return `${unsigned}.${sign("sha256", Buffer.from(unsigned), { key: createPrivateKey(readFileSync(keyPath, "utf8")), dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}
const token = jwt();
async function asc<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`https://api.appstoreconnect.apple.com${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 400)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

// This Mac's Apple Development identity, matched to the team's certificate by its SHA-1.
const local = new Set(
  [...Bun.spawnSync(["security", "find-identity", "-v", "-p", "codesigning"]).stdout.toString().matchAll(/\b([0-9A-F]{40}) "Apple Development/g)].map((m) => m[1]),
);
const certs = (await asc("GET", "/v1/certificates?filter[certificateType]=DEVELOPMENT,IOS_DEVELOPMENT&limit=50&fields[certificates]=name,certificateContent,expirationDate")).data;
const cert = certs.find((c: any) => local.has(createHash("sha1").update(Buffer.from(c.attributes.certificateContent, "base64")).digest("hex").toUpperCase()));
if (!cert) throw new Error("no Apple Development certificate on the team matches an identity in this Mac's keychain");
const devices = (await asc("GET", "/v1/devices?filter[platform]=IOS&filter[status]=ENABLED&limit=100")).data.filter((d: any) => d.attributes.deviceClass === "IPHONE");
if (!devices.length) throw new Error("no iPhone registered on the team");
console.log(`certificate: ${cert.attributes.name}; phones: ${devices.map((d: any) => d.attributes.name).join(", ")}`);

const dir = join(homedir(), "Library/Developer/Xcode/UserData/Provisioning Profiles");
mkdirSync(dir, { recursive: true });
const problems: string[] = [];
for (const [target, identifier] of Object.entries(TARGETS)) {
  const bundle = (await asc("GET", `/v1/bundleIds?filter[identifier]=${identifier}&limit=10`)).data.find((b: any) => b.attributes.identifier === identifier);
  if (!bundle) {
    problems.push(`${identifier} isn't registered`);
    continue;
  }
  const name = target === "midna" ? "midna Development" : `midna ${target} Development`;
  for (const p of (await asc("GET", `/v1/profiles?filter[name]=${encodeURIComponent(name)}&limit=10`)).data) await asc("DELETE", `/v1/profiles/${p.id}`);
  const made = await asc("POST", "/v1/profiles", {
    data: {
      type: "profiles",
      attributes: { name, profileType: "IOS_APP_DEVELOPMENT" },
      relationships: {
        bundleId: { data: { type: "bundleIds", id: bundle.id } },
        certificates: { data: [{ type: "certificates", id: cert.id }] },
        devices: { data: devices.map((d: any) => ({ type: "devices", id: d.id })) },
      },
    },
  });
  const content = Buffer.from(made.data.attributes.profileContent, "base64");
  const file = join(dir, `${made.data.attributes.uuid}.mobileprovision`);
  writeFileSync(file, content);
  const plist = Bun.spawnSync(["security", "cms", "-D", "-i", file]).stdout.toString();
  const granted = plist.slice(plist.indexOf("<key>Entitlements</key>"));
  const lacks = [
    !granted.includes("com.apple.developer.family-controls") && "Family Controls (Development)",
    !granted.includes(GROUP) && `the app group ${GROUP}`,
  ].filter(Boolean);
  console.log(`${name}: ${lacks.length ? `lacks ${lacks.join(" and ")}` : "ok"}`);
  if (lacks.length) problems.push(`${identifier} lacks ${lacks.join(" and ")}: developer site → Identifiers → ${identifier}`);
}
if (problems.length) {
  console.error(`devprofiles: not ready:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  process.exit(1);
}
