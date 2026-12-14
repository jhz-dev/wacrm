# Design

> Marca: se escribe **Chatteo** con C mayúscula; dominios, URLs y slugs van en minúscula (`chatteo.co`).

> Extraído del código (13-dic-2026). Tokens verificados en `src/app/globals.css` y en las clases de `landing/`. Lo no verificado está marcado.

## Superficies

| Superficie | Ruta | Modo | Sistema |
| --- | --- | --- | --- |
| App (producto) | `src/` | **Operate** | Tokens semánticos + 3 temas |
| Landing (marketing) | `landing/` | **Persuade** | Paleta fija de marca |

Comparten tipografía y nombre, **no** comparten tokens de color. La landing no debe importar `src/globals.css` ni los temas.

## Tipografía

- `Inter` vía `next/font` (`--font-sans`), en app y landing.
- `--font-heading` = `--font-sans` (sin display distinto).
- Mono: Geist Mono (`--font-geist-mono`), solo en app.
- Escala: la de Tailwind 4 (sin escala custom declarada).

## Tokens — App

Semánticos, en `oklch`. Light y dark definidos por separado.

| Token | Dark | Light |
| --- | --- | --- |
| `--background` | `oklch(0.13 0.01 260)` | `oklch(0.99 0.002 260)` |
| `--foreground` | `oklch(0.985 0 0)` | `oklch(0.21 0.01 260)` |
| `--card` | `oklch(0.18 0.01 260)` | `oklch(1 0 0)` |
| `--muted` | `oklch(0.22 0.01 260)` | `oklch(0.967 0.003 260)` |
| `--border` | `oklch(0.28 0.01 260)` | `oklch(0.922 0.004 260)` |
| `--radius` | `0.625rem` | `0.625rem` |

### Acento: 3 temas (`html[data-theme]`)

| Tema | `--primary` | Nota |
| --- | --- | --- |
| `emerald` (**default**) | `#065F46` | El mismo verde de la landing; es el que se ve hoy |
| `violet` | `oklch(0.526 0.247 293)` | Opción del usuario, ya no es el default |
| `cobalt` | `oklch(0.585 0.2 254)` | — |

Cada tema redefine `--primary`, `--primary-hover`, `--primary-soft`, `--ring`, `--chart-1/2` y `--sidebar-*`. Un cambio de marca **no** debe tocar los tres temas a mano: conviene fijar el default y dejar los otros como opciones.

### Estado

`--status-good` (`#0ca30c` dark / `#0b7f0b` light), `--status-warning` (`#fab219` / `#946100`), `--status-serious` (`#c2532a`), `--status-critical` (`#c43232`).

## Tokens — Landing

Fijos, sin temas. Usados como clases arbitrarias en `landing/app` y `landing/components`.

| Rol | Hex | Uso |
| --- | --- | --- |
| Verde marca | `#065F46` | Títulos, CTA principal |
| Fondo crema | `#FFFBEB` | Fondo de página |
| Texto ámbar | `#92400E` | Cuerpo sobre crema |
| Acento ámbar | `#D97706` | Detalles, énfasis |

## Componentes

- App: primitives en `src/components/ui` (shadcn sobre Base UI), con CVA + `tailwind-merge`. No reimplementar botones/inputs.
- Landing: componentes propios en `landing/components`; no importa primitives del app.
- Iconografía: `lucide-react` en ambas.

## Constraints

- No introducir un cuarto tema ni una paleta nueva sin decisión de producto.
- La landing no hereda dark mode; es siempre clara por decisión de marca.
- `--radius` es la única escala de radios declarada (10px); no hay tokens de sombra propios (se usan las de Tailwind).

## Preguntas abiertas

- No hay `DESIGN.md` previo, así que esto es el primer registro; cualquier cambio visual posterior debe actualizarlo.
- El favicon (`src/app/icon.tsx`) pasó de violeta `#7c3aed` a `#065F46`, alineado con la landing.
