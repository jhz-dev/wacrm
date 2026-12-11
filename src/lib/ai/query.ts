import { contentText, type ChatMessage } from './types'

/**
 * The text to retrieve knowledge against: the most recent customer
 * (`user`) turn in the conversation context. Falls back to the last
 * message of any role, then empty string. Shared by the draft route and
 * the auto-reply bot so both query the knowledge base the same way.
 * Multimodal turns flatten to their text projection (image bytes are
 * useless to a text-embedding query).
 */
export function latestUserMessage(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') return contentText(messages[i].content)
  }
  return messages.length > 0
    ? contentText(messages[messages.length - 1].content)
    : ''
}

/**
 * Los últimos `limit` turnos del cliente (rol `user`), unidos en orden
 * cronológico (más antiguo → más reciente) con saltos de línea. Turnos
 * vacíos y del asistente se ignoran; los multimodales se aplatan a su
 * proyección de texto (los bytes de imagen no aportan a la calificación).
 *
 * FIX 6: la calificación de leads mira una VENTANA de turns, no solo el
 * último. Un lead que preguntó precio/cupo y cierra con un "gracias"
 * seguiría pareciendo frío si solo leyéramos el mensaje final; con la
 * ventana, la intención de los turnos previos sostiene la temperatura.
 */
export function recentUserMessages(
  messages: ChatMessage[],
  limit = 4,
): string {
  const texts: string[] = []
  for (let i = messages.length - 1; i >= 0 && texts.length < limit; i--) {
    if (messages[i].role !== 'user') continue
    const t = contentText(messages[i].content).trim()
    if (t) texts.push(t)
  }
  return texts.reverse().join('\n')
}
