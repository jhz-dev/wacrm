import { ImageResponse } from "next/og";

// Copia del src/app/icon.tsx del app (la marca que hoy ve el visitante
// de la landing live — paridad ante todo): rounded square violeta +
// chat-square blanco. Next.js lo renderiza en BUILD time e inyecta
// <link rel="icon"> en el <head>.
//
// Diferencia con el app: sin `export const runtime = "edge"` — el
// static export no soporta runtime edge; sin esa línea el icono se
// genera como asset estático durante `next build`, que es justo lo
// que un hosting estático necesita.
//
// Pendiente de diseño (etapa de cutover): este icono violeta es
// herencia del template upstream y no usa la paleta de marca del
// landing (#065F46/#D97706); cambiarlo es una decisión de marca, no
// de este split.

// Next 16 + output:"export": las file-based metadata routes que
// generan binarios deben declarar force-static explícitamente.
export const dynamic = "force-static";

export const size = { width: 32, height: 32 };
export const contentType = "image/png";

export default function Icon() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: "#7c3aed", // primary (Hostinger-aligned purple)
          borderRadius: 6,
        }}
      >
        <svg
          width="20"
          height="20"
          viewBox="0 0 24 24"
          fill="none"
          stroke="#ffffff"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        </svg>
      </div>
    ),
    { ...size },
  );
}
