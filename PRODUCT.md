# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Dueño o encargado de una **PyME colombiana** (1–20 personas, sin equipo técnico) que atiende y vende por WhatsApp. Su situación: varias personas contestando desde el mismo número, leads que se pierden en el chat, cobros que se acuerdan por mensaje y se persiguen a mano. No tiene implementador ni agencia: espera configurarlo solo, en una tarde.

## Product Purpose

Un CRM que convierte la operación de WhatsApp en un flujo ordenado: inbox compartido, contactos y pipeline, respuestas automáticas con IA, y cobro con Wompi sin salir de la conversación. Existe para que una PyME deje de perder ventas por desorden y no por falta de demanda. Éxito = más conversaciones que terminan en un pago, con menos seguimiento manual.

## Positioning

**WhatsApp + IA + pagos en un solo flujo.** Un competidor puede copiar el inbox o el chatbot, pero no el recorrido completo: el link de pago se genera y se reconcilia dentro del mismo hilo, en COP, con Wompi. Ese mecanismo obliga a integrar pagos locales y a modelar el estado de la conversación y el del cobro como una sola cosa.

## Operating Context

- La conversación es el sistema operativo: inbox compartido con asignación, notas y presencia del equipo.
- El dueño trabaja desde el celular y la web; la mayoría de sus clientes, solo desde WhatsApp.
- Cobra en pesos colombianos con Wompi (checkout y links de pago), con suscripción de la plataforma y cobros propios del negocio (BYOA).
- La IA responde con la información del negocio; el operador puede tomar el control del hilo.
- Onboarding guiado y trial, pensados para alguien que nunca configuró un CRM.

## Capabilities and Constraints

- Multi-tenant con RLS por cuenta; un número de WhatsApp pertenece a una sola cuenta.
- Canales: WhatsApp Cloud API (multi-WABA), webhooks firmados, media en buckets privados.
- IA: proveedores OpenAI-compatible, opción de clave propia por cuenta (BYOA); conocimiento por vertical.
- Pagos: Wompi en COP, webhooks firmados, reconciliación; suscripciones de plataforma con trial.
- Automatizaciones y flows con ejecución por cron; notificaciones y presencia en tiempo real.
- Locales soportados por el código: **es, en, ko, pt**. Hoy el mercado que se vende es **español LATAM + inglés**; el core es Colombia.
- No hay app nativa; todo es web (mobile-first en el uso real).
- Decisión abierta: el alcance de verticales (más allá de la actual) no está definido.

## Brand Commitments

- Nombre: **Chatteo**, siempre con C mayúscula al escribirlo como marca. Dominios, URLs, emails y slugs van en minúscula: `chatteo.co`, `app.chatteo.co`, `auth@chatteo.co`. Dominio de producto `app.chatteo.co`, marketing `chatteo.co`.
- Voz: directa, en español colombiano, sin jerga técnica; le habla a un dueño de negocio, no a un desarrollador.
- Terminología del producto: "cuenta", "inbox", "pipeline", "contacto", "automatización", "trial", "plan".
- Identidad visual y paleta: ver `DESIGN.md`.

## Evidence on Hand

- Repo con producto funcional, 45 tablas con RLS, migraciones versionadas y 3050 tests.
- Landing pública en producción con precios reales (ingresos por WhatsApp, no por formulario).
- Flujos de prueba documentados en `scripts/qa/` (mocks de Wompi, IA y Meta) y evidencia en `demos/`.
- No hay testimonios, casos de estudio ni métricas de clientes todavía: no fabricar.

## Product Principles

1. **La conversación manda.** Toda función se mide por si ayuda a cerrar una venta dentro del hilo, no por si agrega un panel más.
2. **Configurable en una tarde.** Si un dueño de negocio no puede dejarlo andando solo, no está terminado.
3. **El dinero es parte del flujo.** Precio, cobro y estado del pago viven junto a la conversación, no en otra herramienta.
4. **La IA propone, el humano decide.** Automatizar sin quitarle el control del hilo al operador.
5. **Local por defecto.** COP, Wompi, español colombiano y WhatsApp como canal principal; lo demás es secundario.
