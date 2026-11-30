// Text and links the site's pages share. The fan content notice exists here once; the footer on every page
// shows it (app/site-footer.tsx). Bot messages never carry it.

export const SITE_NAME = "Field Report";

/**
 * The notice Wizards of the Coast's Fan Content Policy asks fan content to carry (its rule 2, "Tell the
 * Community it's unofficial"; https://company.wizards.com/en/legal/fancontentpolicy, last updated November 15,
 * 2017, read November 2026). The wording is the policy's own, with our title in place of "[Title of your Fan
 * Content]". The policy gives no shorter form, so it is shown whole. Do not reword it.
 */
export const FAN_CONTENT_NOTICE =
  `${SITE_NAME} is unofficial Fan Content permitted under the Fan Content Policy. Not approved/endorsed by Wizards. ` +
  "Portions of the materials used are property of Wizards of the Coast. ©Wizards of the Coast LLC.";

export const TOPDECK_URL = "https://topdeck.gg";
/** The terms TopDeck's API data is used under. */
export const TOPDECK_TERMS_URL = "https://topdeck.gg/developer-terms";
export const CEDHSTATS_URL = "https://cedhstats.org/about";

/** When the terms and privacy pages were last changed. */
export const PAGES_UPDATED = "29 November 2026";

/** The address players and admins write to (CONTACT_EMAIL), or null while none is published. */
export const contactEmail = (env: Record<string, string | undefined> = process.env): string | null => env.CONTACT_EMAIL?.trim() || null;
