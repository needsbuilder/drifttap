// Writes the network whitelist in app.json from deploy.config.json so the
// deployed backend origin lives in exactly one place.
import { readFileSync, writeFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const deploy = JSON.parse(readFileSync(new URL("deploy.config.json", root), "utf8"));
const manifestUrl = new URL("app.json", root);
const manifest = JSON.parse(readFileSync(manifestUrl, "utf8"));

// An empty or placeholder origin is not a deployment: the manifest then lists
// only the local backend, which is what the simulator build talks to.
const deployed = deploy.apiOrigin && !deploy.apiOrigin.includes("example.com") ? deploy.apiOrigin : "";
if (deployed && !deployed.startsWith("https://")) {
  throw new Error("deploy.config.json apiOrigin must be an https:// origin (the pairing form posts API credentials)");
}
const whitelist = ["http://localhost:3102"];
if (deployed) whitelist.push(new URL(deployed).origin);

const network = manifest.permissions.find((p) => p.name === "network");
network.whitelist = [...new Set(whitelist)];
writeFileSync(manifestUrl, JSON.stringify(manifest, null, 2) + "\n");
console.log("app.json network whitelist:", network.whitelist.join(", "));
