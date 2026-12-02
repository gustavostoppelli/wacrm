// Formata o horário da reunião para as mensagens de lembrete.
//
// Bug real (02/12/2026): o texto do lembrete usava toLocaleString sem
// `timeZone`, então o horário saía no fuso do SERVIDOR (UTC) e não no da
// conta: uma reunião às 15:00 de Brasília chegava ao lead como "18:00".

export const DEFAULT_MEETING_TIMEZONE = 'America/Sao_Paulo'

export function formatMeetingWhen(
  meetingAtIso: string | null | undefined,
  timeZone: string | null | undefined,
): string {
  if (!meetingAtIso) return ''
  const date = new Date(meetingAtIso)
  if (Number.isNaN(date.getTime())) return ''
  const tz = timeZone || DEFAULT_MEETING_TIMEZONE
  try {
    return date.toLocaleString('pt-BR', {
      timeZone: tz,
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    // Fuso inválido guardado na config: cai no padrão em vez de quebrar o envio.
    return date.toLocaleString('pt-BR', {
      timeZone: DEFAULT_MEETING_TIMEZONE,
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
  }
}
