const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/**
 * Remove text GitHub does not render but agents receive in full: HTML comments, zero-width
 * and bidi control characters, and Unicode tag characters ("ASCII smuggling"). Hidden text is
 * the main carrier of prompt injection aimed at coding agents on GitHub.
 */
export function sanitizeUntrustedText(text) {
  return String(text ?? "")
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/[\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/g, "")
    .replace(/[\u{E0000}-\u{E007F}]/gu, "");
}

/**
 * Whether feedback from this author may steer a write-capable agent: repository owners,
 * members and collaborators, plus explicitly allowlisted review bots. Anyone else on GitHub
 * can comment, so their text never reaches a fixer.
 */
export function isTrustedAuthor({ login = "", association = "" } = {}, allowedBots = []) {
  if (TRUSTED_ASSOCIATIONS.has(String(association).toUpperCase())) return true;
  const name = String(login).toLowerCase().replace(/\[bot\]$/, "");
  return Boolean(name) && allowedBots.some((bot) => String(bot).toLowerCase().replace(/\[bot\]$/, "") === name);
}
