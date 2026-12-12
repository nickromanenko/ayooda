// Retired Gemini model ids → stable aliases (existing workspaces may still have
// legacy ids stored in Firestore).
export const LEGACY_MODEL_MAP: Record<string, string> = {
  'gemini-2.5-flash': 'google/gemini-2.5-flash',
  'gemini-2.5-pro': 'google/gemini-2.5-pro',
  'gemini-flash-latest': 'google/gemini-2.5-flash',
  'gemini-pro-latest': 'google/gemini-2.5-pro',
}
