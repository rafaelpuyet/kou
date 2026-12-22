// Verifies the Ed25519 signature of the release manifest. The public key is embedded here;
// the private key lives only in the release workflow secret and never in the repository.
import { createPublicKey, verify } from "node:crypto";

const UPDATE_PUBLIC_KEY = "9Gs8/SglZhtmk3SJQ8Z/0Owsaeyl9WbbM7rIYqY0zFg=";
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");

/** Verifies `signature` (base64) over the manifest without its `signature` field. */
export function verifyManifestSignature(
  manifest: Record<string, unknown>,
  publicKeyBase64 = UPDATE_PUBLIC_KEY,
): boolean {
  const signature = manifest["signature"];
  if (typeof signature !== "string" || signature === "") return false;
  const { signature: _ignored, ...unsigned } = manifest;
  try {
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI, Buffer.from(publicKeyBase64, "base64")]),
      format: "der",
      type: "spki",
    });
    return verify(
      null,
      Buffer.from(JSON.stringify(unsigned)),
      key,
      Buffer.from(signature, "base64"),
    );
  } catch {
    return false;
  }
}
