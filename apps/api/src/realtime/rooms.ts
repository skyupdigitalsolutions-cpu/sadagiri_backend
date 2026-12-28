/** Socket.IO room names (docs/api/realtime.md). The server alone joins sockets to rooms. */
export const rooms = {
  user: (userId: string) => `user:${userId}`,
  admins: 'role:admin',
  session: (sessionId: string) => `session:${sessionId}`,
  patientStaff: (patientId: string) => `patient:${patientId}:staff`,
  patientFamily: (patientId: string) => `patient:${patientId}:family`,
  conversation: (conversationId: string) => `conversation:${conversationId}`,
} as const;
