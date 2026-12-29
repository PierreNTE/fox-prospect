import { describe, it, expect } from "vitest";
import { buildEmail, mailtoHref, nextStep, pickFact, sentLine } from "../lib/outreach.js";
import { parseSentEmails, planSentEmails } from "../lib/sent-emails.js";

const lead = { id: 1, name: "Acme", health_status: "active", email: { email: "jean.martin@acme.fr", confidence: "trouvé" },
  recipient: { name: "Jean Martin" }, emails_sent: [] };
const sent = (...days) => ({ ...lead, emails_sent: days.map((d) => ({ at: `${d}T10:00:00`, to: lead.email.email })), last_email_at: `${days.at(-1)}T10:00:00` });

describe("nextStep", () => {
  it("premier mail, puis relance après 5 jours ouvrés, puis arrêt", () => {
    expect(nextStep(lead, "2026-12-01").step).toBe("premier");
    expect(nextStep(sent("2026-12-01"), "2026-12-07")).toMatchObject({ state: "attente", due: "2026-12-08" });
    expect(nextStep(sent("2026-12-01"), "2026-12-08")).toMatchObject({ state: "a_faire", step: "relance1" });
    expect(nextStep(sent("2026-12-01", "2026-12-08"), "2026-12-20").step).toBe("relance2");
    expect(nextStep(sent("2026-12-01", "2026-12-08", "2026-12-15"), "2026-12-30").state).toBe("termine");
  });
  it("ne propose rien après une réponse, un STOP ou un « pas intéressé »", () => {
    expect(nextStep({ ...sent("2026-12-01"), email_replied: true }, "2026-12-30").state).toBe("repondu");
    expect(nextStep({ ...lead, email_opt_out: true }, "2026-12-30").state).toBe("bloque");
    expect(nextStep({ ...lead, call_status: "pas_interesse" }, "2026-12-30").state).toBe("bloque");
  });
});

describe("texte et envoi", () => {
  it("n'ajoute un fait que s'il est sourcé, récent et demandé", () => {
    const now = Date.parse("2026-12-29");
    expect(pickFact({ news: [{ titre: "Vieux", url: "u", date: "2024-01-01" }] }, { now })).toBeNull();
    const fact = pickFact({ news: [{ titre: "Acme ouvre un site", url: "u", source: "Presse", date: "2026-11-01" }] }, { now });
    expect(buildEmail("premier", { ...lead, email_fact: fact }, { withFact: false }).body).not.toContain("Acme ouvre");
    expect(buildEmail("premier", { ...lead, email_fact: fact }).body).toContain("Acme ouvre un site");
  });
  it("prépare un lien mailto et une ligne que le suivi sait relire", () => {
    const mail = buildEmail("premier", lead, { sender: { sender_name: "Pierre", sender_phone: "06 00 00 00 00" } });
    expect(mailtoHref(lead.email.email, mail)).toMatch(/^mailto:jean\.martin@acme\.fr\?subject=/);
    const { rows } = parseSentEmails(sentLine(lead, { subject: mail.subject, at: "2026-12-29T10:40" }));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ to_email: "jean.martin@acme.fr", status: "envoye", sent_at: "2026-12-29T10:40:00" });
  });
  it("une relance « Re: » n'est pas signalée comme doublon", () => {
    const l = { ...sent("2026-12-01"), domain: "acme.fr" };
    const rows = [{ to_email: lead.email.email, to_name: "", subject: "Re: Acme", sent_at: "2026-12-08T10:00:00", status: "envoye" }];
    expect(planSentEmails(rows, [l]).issues.filter((i) => i.kind === "doublon")).toHaveLength(0);
  });
});
