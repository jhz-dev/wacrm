// ============================================================
// encrypt-token.mjs — cifra un secreto con el encrypt() DEL REPO
// (src/lib/whatsapp/encryption.ts, AES-256-GCM) para poder insertar
// filas válidas por psql en la corrida E2E (whatsapp_config, etc.).
//
// Node >= 23.6 importa el .ts directamente (type stripping nativo).
// ENCRYPTION_KEY se lee de .env.local (o del entorno, si ya está).
//
// Uso (preferido: el plaintext va por stdin, no en argv/`ps`):
//   printf '%s' "<texto-en-claro>" | node scripts/qa/encrypt-token.mjs
// Compatibilidad: node scripts/qa/encrypt-token.mjs "<texto-en-claro>"
//      → imprime el ciphertext <iv-hex>:<ct-hex>:<tag-hex> en stdout.
// Hace un round-trip decrypt() de verificación antes de imprimir.
// ============================================================
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

if (!process.env.ENCRYPTION_KEY) {
  const envFile = fs.readFileSync(path.join(repoRoot, ".env.local"), "utf8");
  const match = envFile.match(/^ENCRYPTION_KEY=(.+)$/m);
  if (!match) {
    console.error("ENCRYPTION_KEY no está en .env.local ni en el entorno");
    process.exit(1);
  }
  process.env.ENCRYPTION_KEY = match[1].trim();
}

const plaintext =
  process.argv[2] !== undefined
    ? process.argv[2]
    : fs.readFileSync(0, "utf8").replace(/\r?\n$/, "");
if (!plaintext) {
  console.error(
    'uso: printf \'%s\' "<texto>" | node scripts/qa/encrypt-token.mjs',
  );
  process.exit(1);
}

// Import DINÁMICO: encryption.ts lee process.env.ENCRYPTION_KEY al
// cargar el módulo, así que el env debe estar listo antes.
// Monorepo: el módulo vive en apps/web/src/lib/whatsapp/encryption.ts.
const { encrypt, decrypt } = await import(
  path.join(repoRoot, "apps/web/src/lib/whatsapp/encryption.ts")
);

const ciphertext = encrypt(plaintext);
const roundTrip = decrypt(ciphertext);
if (roundTrip !== plaintext) {
  console.error("FALLO el round-trip encrypt→decrypt");
  process.exit(1);
}
console.log(ciphertext);
