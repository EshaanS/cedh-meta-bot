// The footer of every page (app/layout.tsx): links to the privacy and terms pages and the contact address,
// and the unofficial fan content notice. The notice's wording is fixed (src/site/text.ts).
import { contactEmail, FAN_CONTENT_NOTICE } from "../src/site/text";

/** "name@example.org" as a mail link, or a plain note while no address is published. */
export function Contact() {
  const contact = contactEmail();
  return contact ? <a href={`mailto:${contact}`}>{contact}</a> : <>not yet published</>;
}

export function SiteFooter() {
  return (
    <footer style={{ marginTop: "3rem", paddingTop: "1rem", borderTop: "1px solid #bbb", fontSize: "0.85rem" }}>
      <p>
        <a href="/">Field Report</a> · <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a> · Contact: <Contact />
      </p>
      <p>{FAN_CONTENT_NOTICE}</p>
    </footer>
  );
}
