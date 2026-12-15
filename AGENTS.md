<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

<!-- BEGIN:project-context -->
# Contexto del proyecto (Obsidian)

Las decisiones de producto, el estado de la infraestructura y los runbooks viven en el vault de Obsidian, **fuera** de este repo:

- Vault: `/Users/jhz/Documents/valkajo-vault`
- Carpeta del proyecto: `Projects/wacrm/`

**Consultalo antes de decidir algo de:** infraestructura, DNS/dominios, deploy, correo, billing, proveedores (Wompi, Meta, IA) o alcance de producto. Las notas relevantes son las que empiezan con `Decisión -`, `Runbook -`, `Plan -` y `Estado -`.

Límites, para que no se contradigan:

- El **repo** manda para código, schema, migraciones y tests.
- El **vault** manda para el porqué de una decisión y para el estado de servicios externos.
- Si discrepan: el repo gana en código, y la nota del vault se corrige.

No recorras el vault entero en cada tarea — tiene notas de estrategia y competencia que no aplican al código. Abrí `Projects/wacrm/` y elegí la nota por tema.
<!-- END:project-context -->

<!-- BEGIN:secrets-policy -->
# Secretos

Ningún secret, key o token se commitea — **ni de desarrollo, ni "local", ni de ejemplo con valor real**. GitHub secret scanning lo marca en repos públicos y un valor commiteado se considera comprometido aunque fuera solo de dev.

- En archivos versionados (`supabase/config.toml`, `.env.example`, docs) solo van referencias por entorno (`env(NOMBRE)`) o placeholders **vacíos**.
- Los valores reales de desarrollo viven en `.env` / `.env.local` (gitignored) y los genera cada dev, no el repo.
- Si un secret se filtra: rotarlo (generar uno nuevo), sacarlo del repo y cerrar el alerta de secret scanning. El valor viejo ya no se usa aunque estuviera "solo para dev".
<!-- END:secrets-policy -->


