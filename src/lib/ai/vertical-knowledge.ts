import type { SupabaseClient } from '@supabase/supabase-js'
import type { EmbeddingsConfig } from './types'
import { resolveEmbeddingsConfig } from './config'
import { ingestDocument } from './knowledge'
import { isVertical, VERTICALS, type Vertical } from './verticals'

export { VERTICALS, isVertical }
export type { Vertical }

// ============================================================
// Knowledge base inicial por vertical (T4.5).
//
// `seedVerticalKnowledge` siembra las FAQs típicas del rubro
// (horarios, precios, reservas/citas/pedidos, políticas) como
// documentos de la KB del negocio, REUTILIZANDO el pipeline de
// ingesta existente (`ingestDocument` → `chunkText` + `embedTexts`):
// nada de chunking ni embedding propio acá.
//
// Decisiones:
//
//  - IDEMPOTENCIA POR DOCUMENTO (FIX 3): cada FAQ se identifica por su
//    título `vertical:<slug>:<tema>`. El probe es POR DOCUMENTO (no un
//    count global de la vertical), así una siembra que quedó a mitad
//    —insertó 2 de 4 docs, o insertó un doc pero la ingesta de chunks
//    falló— se COMPLETA en el próximo llamado sin duplicar los que ya
//    están completos. Un doc existente sin chunks (ingesta muerta a
//    mitad) se re-ingesta; uno con chunks se saltea. La tabla
//    `ai_knowledge_documents` no tiene columna de vertical ni de origen
//    (migración fuera del alcance), y el título es la única columna
//    indexable por cuenta que viaja al listado de la KB.
//  - EMBEDDINGS PENDING: la config de embeddings es opcional y se
//    resuelve por cuenta + env (`resolveEmbeddingsConfig`). Sin config
//    — o si el provider falla — `ingestDocument` igual inserta los
//    chunks con `embedding NULL` y la búsqueda léxica (FTS 'simple')
//    funciona desde ya. No existe columna de estado en
//    `ai_knowledge_chunks`: embedding NULL ES el estado "pending" de
//    índice semántico, y la ruta /api/ai/knowledge/reindex lo completa
//    cuando la cuenta agrega la key. Resultado se reporta como
//    `keywordOnly: true`.
//  - BEST-EFFORT: jamás lanza. Un fallo por documento se registra en
//    `errors` y la siembra continúa con el siguiente; el onboarding no
//    puede romperse por la KB inicial.
//  - COPY EN ESPAÑOL DIRECTO (no catalogado): este contenido NO es UI
//    ni copy saliente del producto — son DATOS del negocio (lo que el
//    dueño pegaría a mano en su KB) que el RAG recupera para responder
//    a clientes colombianos en WhatsApp. Mismo precedente que
//    AUDIO_STT_FAILURE_REPLY (defaults.ts): el destinatario final es
//    siempre ES, independiente del locale del dashboard.
// ============================================================

export interface SeedVerticalKnowledgeResult {
  /** true cuando se hizo algún trabajo (insert o re-ingesta). false si
   *  todos los documentos de la vertical ya estaban completos. */
  seeded: boolean
  /** Documentos insertados en este llamado. */
  documents: number
  /** Documentos que ya existían pero estaban SIN chunks (una ingesta
   *  previa murió a mitad) y fueron re-ingestados en este llamado. */
  reingested: number
  /** true cuando los chunks quedaron SIN embedding (pending semántico):
   *  la cuenta no tiene key de embeddings o el provider falló. La
   *  búsqueda léxica funciona igual. */
  keywordOnly: boolean
  /** Fallos best-effort por documento (nunca lanza). */
  errors: string[]
}

interface FaqDoc {
  tema: string
  content: string
}

const PRECIOS_NO_INVENTAR =
  'Precios: los define el negocio — no inventes. ' +
  'El asistente NUNCA debe inventar precios, tarifas, promociones ni descuentos que no estén documentados aquí. ' +
  'Si el cliente pregunta por un precio que no aparece en esta base de conocimiento, la respuesta correcta es decirle ' +
  'con gusto que lo confirmamos y que una persona del equipo le responde, o invitarlo a escribir para coordinarlo.'

function faqs(vertical: Vertical): FaqDoc[] {
  switch (vertical) {
    case 'gym':
      return [
        {
          tema: 'horarios',
          content:
            'Horarios de {{NOMBRE_NEGOCIO}}: los horarios de atención y de clases los define el negocio y se actualizan en este documento. ' +
            'Cuando el cliente pregunte por horarios, comparte únicamente los que estén registrados aquí; si no están cargados, ofrece confirmarlos por el equipo.\n\n' +
            'Días festivos: la operación puede cambiar. Antes de prometer un horario en festivo, verifica con el equipo de {{NOMBRE_NEGOCIO}}.',
        },
        {
          tema: 'precios',
          content: `${PRECIOS_NO_INVENTAR}\n\nPlanes de {{NOMBRE_NEGOCIO}}: el negocio ofrece planes de membresía (por ejemplo, mensual, trimestral y anual) y clases sueltas. Los valores vigentes de cada plan los carga el negocio en este documento; hasta que no estén aquí, no se mencionan cifras.`,
        },
        {
          tema: 'reservas',
          content:
            'Reservas de clases en {{NOMBRE_NEGOCIO}}: los clientes pueden reservar su cupo escribiendo por WhatsApp. ' +
            'La reserva queda confirmada cuando el equipo responde. Se recomienda llegar 10 minutos antes de la clase.\n\n' +
            'Cancelaciones: si el cliente no puede asistir, pedimos avisar con la mayor anticipación posible para liberar el cupo a otra persona.',
        },
        {
          tema: 'politicas',
          content:
            'Políticas de {{NOMBRE_NEGOCIO}}: para entrenar se recomienda traer toalla personal, hidratación y ropa cómoda. ' +
            'El equipo puede definir reglas adicionales (uso de lockers, acompañantes, menores de edad); cualquier política no documentada aquí se consulta con el equipo antes de afirmarla.\n\n' +
            'Congelamientos y novedades de la membresía: los gestiona el equipo del negocio caso por caso.',
        },
      ]
    case 'classes':
      return [
        {
          tema: 'horarios',
          content:
            'Horarios de clases de {{NOMBRE_NEGOCIO}}: la programación semanal (días, horas y profesores) la define el negocio y se documenta aquí. ' +
            'Comparte solo los horarios cargados; si la clase que buscan no aparece, ofrece confirmarla con el equipo.\n\n' +
            'Puntualidad: pedimos llegar 5-10 minutos antes para no interrumpir la clase.',
        },
        {
          tema: 'precios',
          content: `${PRECIOS_NO_INVENTAR}\n\nModalidades de {{NOMBRE_NEGOCIO}}: normalmente hay clase suelta, paquetes de clases y suscripciones mensuales. Los valores vigentes los carga el negocio en este documento; hasta entonces, no se mencionan cifras.`,
        },
        {
          tema: 'reservas',
          content:
            'Reserva de cupos en {{NOMBRE_NEGOCIO}}: los cupos son limitados y se reservan por WhatsApp. ' +
            'La reserva queda firme cuando el equipo la confirma. Si el cliente ya tiene cupo, invítalo a avisar si no podrá asistir.\n\n' +
            'Lista de espera: cuando una clase está llena, el equipo puede anotar al cliente en lista de espera y avisarle si se libera un cupo.',
        },
        {
          tema: 'politicas',
          content:
            'Políticas de {{NOMBRE_NEGOCIO}}: ropa cómoda, hidratación y llegada puntual. Los niveles y requisitos por clase (principiante, intermedio, avanzado) los define el negocio.\n\n' +
            'Recuperaciones: si el cliente pierde una clase, las políticas de recuperación o congelamiento de paquetes las maneja el equipo caso por caso; no prometas condiciones que no estén documentadas aquí.',
        },
      ]
    case 'clinic':
      return [
        {
          tema: 'horarios',
          content:
            'Horarios de atención de {{NOMBRE_NEGOCIO}}: los horarios de consulta y de atención telefónica los define el negocio y se registran aquí. ' +
            'Comparte únicamente los horarios cargados y, ante una duda de disponibilidad real, ofrece confirmar con el equipo.\n\n' +
            'Urgencias: {{NOMBRE_NEGOCIO}} no es un servicio de urgencias. Si el paciente describe una urgencia médica, indícale con calidez contactar su línea de emergencias o acercarse al servicio de urgencias más cercano.',
        },
        {
          tema: 'precios',
          content: `${PRECIOS_NO_INVENTAR}\n\nConsultas y procedimientos de {{NOMBRE_NEGOCIO}}: los valores de consulta, controles y procedimientos los carga el negocio en este documento. La aceptación de seguros o planes de salud también la define el negocio; no la afirmes sin que esté documentada.`,
        },
        {
          tema: 'citas',
          content:
            'Agendamiento de citas en {{NOMBRE_NEGOCIO}}: las citas se agendan por WhatsApp con el equipo. ' +
            'Para agendar suelen pedirse: nombre completo, documento, motivo de la consulta y disponibilidad del paciente.\n\n' +
            'Confirmación y reprogramación: la cita queda confirmada cuando el equipo la confirma. Pedimos avisar con anticipación si el paciente necesita reprogramar, para ofrecer el espacio a otra persona.',
        },
        {
          tema: 'politicas',
          content:
            'Políticas de {{NOMBRE_NEGOCIO}}: se recomienda llegar 10 minutos antes de la cita y traer documentos o exámenes previos cuando el profesional lo haya indicado.\n\n' +
            'Datos del paciente: la información de salud es sensible. El asistente no diagnostica, no interpreta exámenes ni sugiere tratamientos: esas preguntas se derivan siempre al profesional del equipo. Tampoco entrega datos de otros pacientes.',
        },
      ]
    case 'shop':
      return [
        {
          tema: 'horarios',
          content:
            'Horarios de {{NOMBRE_NEGOCIO}}: los horarios de atención de la tienda y de despacho de pedidos los define el negocio y se documentan aquí. ' +
            'Comparte solo lo que esté cargado; ante cualquier duda de horarios en festivos, ofrece confirmar con el equipo.',
        },
        {
          tema: 'precios',
          content: `${PRECIOS_NO_INVENTAR}\n\nCatálogo de {{NOMBRE_NEGOCIO}}: los productos, tallas, referencias y valores vigentes los carga el negocio en este documento. La disponibilidad de stock cambia día a día: confírmala con el equipo antes de afirmarla.`,
        },
        {
          tema: 'pedidos',
          content:
            'Pedidos en {{NOMBRE_NEGOCIO}}: los clientes pueden pedir por WhatsApp. El equipo confirma disponibilidad, total y forma de pago antes de despachar.\n\n' +
            'Domicilios y entregas: las zonas de entrega, costos y tiempos de despacho los define el negocio; si no están documentados aquí, ofrece confirmarlos.\n\n' +
            'Reposición de stock: cuando un producto agotado vuelve a estar disponible, el equipo puede avisar a los clientes interesados por WhatsApp.',
        },
        {
          tema: 'politicas',
          content:
            'Políticas de {{NOMBRE_NEGOCIO}}: los cambios y devoluciones los gestiona el equipo caso por caso (normalmente dentro de un plazo definido por el negocio y con el producto sin uso).\n\n' +
            'Pagos: los medios de pago aceptados los define el negocio. No confirmes medios de pago que no estén documentados aquí.',
        },
      ]
  }
}

/** Convierte un patrón LIKE de Postgres (`%` = comodín) a RegExp. */
function likeToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`^${escaped.replace(/%/g, '.*')}$`)
}

/**
 * Documentos de la vertical ya presentes en la cuenta: title → id.
 * Fail-safe: cualquier error ⇒ mapa vacío (se re-insertará, y el unique
 * de título no aplica acá, pero el probe por doc evita duplicar en el
 * camino feliz).
 */
async function loadExistingVerticalDocs(
  db: SupabaseClient,
  accountId: string,
  marker: string,
): Promise<Map<string, string>> {
  const map = new Map<string, string>()
  try {
    const { data, error } = await db
      .from('ai_knowledge_documents')
      .select('id, title')
      .eq('account_id', accountId)
      .like('title', `${marker}%`)
    if (error || !Array.isArray(data)) return map
    for (const row of data as { id: string; title: string }[]) {
      map.set(row.title, row.id)
    }
  } catch {
    // best-effort: mapa vacío
  }
  return map
}

/** ¿El documento ya tiene chunks? (una ingesta previa murió a mitad si
 *  el doc existe pero no tiene chunks). Fail-safe: error ⇒ false. */
async function docHasChunks(
  db: SupabaseClient,
  documentId: string,
): Promise<boolean> {
  try {
    const { count, error } = await db
      .from('ai_knowledge_chunks')
      .select('id', { count: 'exact', head: true })
      .eq('document_id', documentId)
    if (error) return false
    return (count ?? 0) > 0
  } catch {
    return false
  }
}

/**
 * Siembra la KB inicial de una vertical. IDEMPOTENTE POR DOCUMENTO
 * (FIX 3) y best-effort: nunca lanza (los fallos por documento viajan en
 * `errors`). Cada FAQ se probea por su título exacto
 * `vertical:<slug>:<tema>`:
 *   - no existe            → se inserta + ingesta;
 *   - existe SIN chunks    → se re-ingesta (ingesta previa murió a mitad);
 *   - existe CON chunks    → se saltea (no duplica).
 * Así una siembra parcial (p. ej. 1 de 4 docs) se completa en el próximo
 * llamado sin tocar los que ya están completos. Ver decisiones en el
 * banner del módulo.
 */
export async function seedVerticalKnowledge(args: {
  db: SupabaseClient
  accountId: string
  vertical: Vertical
  /** Nombre del negocio para resolver {{NOMBRE_NEGOCIO}} en el copy. */
  nombreNegocio: string
}): Promise<SeedVerticalKnowledgeResult> {
  const { db, accountId, vertical } = args
  const nombre = args.nombreNegocio.trim() || 'nuestro negocio'
  const errors: string[] = []

  try {
    const marker = `vertical:${vertical}:`
    // Probe POR DOCUMENTO: title → id de los ya sembrados de esta vertical.
    const existing = await loadExistingVerticalDocs(db, accountId, marker)

    // Config de embeddings (opcional): carga diferida, solo si habrá ingesta.
    let keyLoaded = false
    let embeddings: EmbeddingsConfig | null = null
    const ensureKey = async (): Promise<void> => {
      if (keyLoaded) return
      keyLoaded = true
      try {
        embeddings = (await resolveEmbeddingsConfig(db, accountId)).config
      } catch (err) {
        errors.push(
          `embeddings key: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }

    let documents = 0
    let reingested = 0
    let keywordOnly = false

    for (const faq of faqs(vertical)) {
      const title = `${marker}${faq.tema}`
      const content = faq.content.replaceAll('{{NOMBRE_NEGOCIO}}', nombre)
      try {
        const existingId = existing.get(title)
        if (existingId) {
          // Doc ya existe: solo re-ingestar si se quedó sin chunks.
          if (await docHasChunks(db, existingId)) continue
          await ensureKey()
          const ingest = await ingestDocument(
            db,
            accountId,
            { embeddings },
            existingId,
            content,
          )
          if (ingest.keywordOnly) keywordOnly = true
          reingested += 1
          continue
        }

        // Doc nuevo: insert + ingesta (REUTILIZA el pipeline existente).
        const { data: doc, error: insErr } = await db
          .from('ai_knowledge_documents')
          .insert({
            account_id: accountId,
            created_by: null,
            title,
            content,
            source: 'vertical_seed',
            source_ref: title,
            status: 'active',
          })
          .select('id')
          .single()
        if (insErr || !doc) {
          errors.push(
            `${faq.tema}: ${insErr ? insErr.message : 'insert devolvió fila vacía'}`,
          )
          continue
        }
        await ensureKey()
        const ingest = await ingestDocument(
          db,
          accountId,
          { embeddings },
          doc.id,
          content,
        )
        if (ingest.keywordOnly) keywordOnly = true
        documents += 1
      } catch (err) {
        // ingestDocument lanza ante fallos de DB en chunks: por documento,
        // best-effort — la siembra sigue con el siguiente.
        errors.push(
          `${faq.tema}: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }

    // Sin config de embeddings los chunks nacen pending (embedding NULL):
    // keyword-only aunque ningún embed haya fallado.
    if (!embeddings && (documents > 0 || reingested > 0)) keywordOnly = true

    return {
      seeded: documents > 0 || reingested > 0,
      documents,
      reingested,
      keywordOnly,
      errors,
    }
  } catch (err) {
    // Red de seguridad final: el contrato es no lanzar NUNCA.
    return {
      seeded: false,
      documents: 0,
      reingested: 0,
      keywordOnly: false,
      errors: [
        ...errors,
        `fatal: ${err instanceof Error ? err.message : String(err)}`,
      ],
    }
  }
}
