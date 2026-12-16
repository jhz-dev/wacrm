// ============================================================
// dian/contacts.ts — alias entry point for fiscal contact profiles.
//
// The canonical implementation lives in ./contact-profiles.ts; this
// file keeps the slice naming (`contacts.ts`) while avoiding duplicate
// logic.
// ============================================================

export {
  deleteContactProfile,
  getContactProfile,
  listContactProfiles,
  upsertContactProfile,
  type UpsertContactProfileInput,
} from "./contact-profiles";
