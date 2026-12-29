// Emails de prospection et relances prêts à ouvrir dans Outlook (pur, testé).
// Rien n'est envoyé par l'application : elle prépare le texte, Pierre relit et envoie.
import { addBusinessDays, isLeadOpen } from "./call-session.js";
import { personalizeEmail } from "./who-to-call.js";

export const FOLLOW_UP_DAYS = 5; // jours ouvrés sans retour avant de relancer
export const MAX_SENDS = 3;      // premier mail + 2 relances
const FACT_MAX_MONTHS = 12;

const clean = (s) => String(s || "").replace(/[;\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
const frDate = (iso) => new Date(`${String(iso).slice(0, 10)}T12:00:00Z`).toLocaleDateString("fr-FR");

/**
 * Fait public à citer en accroche, toujours avec sa source. Aucun fait → null.
 * L'utilisateur le vérifie et choisit de l'inclure ou non.
 */
export function pickFact(web = {}, { now = Date.now() } = {}) {
  const tender = (web?.public_contracts || []).find((n) => n.ouvert && n.objet);
  if (tender) {
    return { sentence: `J'ai vu passer votre consultation « ${clean(tender.objet).slice(0, 110)} ».`,
      source: "BOAMP", url: tender.url || null, date: tender.date || null };
  }
  const min = now - FACT_MAX_MONTHS * 30.5 * 86400000;
  const news = (web?.news || []).find((n) => n.titre && n.url && Date.parse(n.date) >= min);
  if (news) {
    return { sentence: `J'ai lu l'article « ${clean(news.titre).slice(0, 110)} »${news.source ? ` (${clean(news.source)})` : ""}.`,
      source: news.source || "Presse", url: news.url, date: news.date };
  }
  return null;
}

const signature = (s = {}) => ["Cordialement,", clean(s.sender_name), clean(s.sender_role), clean(s.sender_phone)].filter(Boolean).join("\n");
const hello = (l) => (l.recipient?.name ? `Bonjour ${clean(l.recipient.name)},` : "Bonjour,");
export const firstSubject = (l) => `${clean(l.name)} x Dell : vos sauvegardes et votre stockage`;

/** step : "premier" | "relance1" | "relance2". */
export function buildEmail(step, lead, { sender = {}, withFact = true } = {}) {
  const subject = step === "premier" ? firstSubject(lead) : `Re: ${firstSubject(lead)}`;
  let lines;
  if (step === "premier") {
    const fact = withFact && lead.email_fact ? `${lead.email_fact.sentence} Cela pose souvent la question de la capacité de stockage et de la protection des données.` : null;
    lines = [
      hello(lead), "",
      "Je suis spécialiste stockage chez Dell Technologies.", ...(fact ? [fact] : []), "",
      "J'aimerais comprendre comment vous fonctionnez aujourd'hui : où sont vos données, comment vous les sauvegardez et en combien de temps vous pourriez les restaurer.", "",
      "Auriez-vous 20 minutes la semaine prochaine ? Je m'adapte à vos disponibilités.", "",
      "Si ce n'est pas vous qui suivez ces sujets, pourriez-vous m'indiquer la bonne personne ? Et si vous préférez ne plus recevoir mes messages, dites-le-moi simplement.",
    ];
  } else if (step === "relance1") {
    lines = [
      hello(lead), "",
      `Je me permets de revenir vers vous au sujet de mon message${lead.last_email_at ? ` du ${frDate(lead.last_email_at)}` : ""}.`, "",
      "Une question simple pour commencer : en cas d'incident, savez-vous en combien de temps vous pourriez restaurer vos données critiques ?", "",
      "Si le sujet mérite un échange, je vous propose 20 minutes.",
    ];
  } else {
    lines = [
      hello(lead), "",
      "Je n'ai pas eu de retour, je ne veux donc pas encombrer votre boîte.", "",
      "Est-ce plutôt :",
      "1. pas le bon moment (je peux revenir dans quelques mois),",
      "2. pas la bonne personne (qui me conseillez-vous ?),",
      "3. pas un sujet pour vous ?", "",
      "Un simple chiffre en réponse me suffit.",
    ];
  }
  const body = [...lines, "", signature(sender)].join("\n");
  // Adresse générique (contact@…) : « À l'attention de » en première ligne.
  return { subject, body: personalizeEmail(body, lead.recipient, { generic: !!lead.email?.generic }) };
}

export const mailtoHref = (to, { subject, body }) =>
  `mailto:${encodeURIComponent(to).replace(/%40/g, "@")}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body.replace(/\n/g, "\r\n"))}`;

/**
 * Où en est ce lead côté email ?
 * { step: "premier" | "relance1" | "relance2" | null, state: "a_faire" | "attente" | "repondu" | "termine" | "bloque", due }
 */
export function nextStep(lead, day) {
  const stop = (state) => ({ step: null, state, due: null });
  if (!lead.email?.email || lead.email_opt_out || lead.email_status === "non_remis") return stop("bloque");
  if (lead.email_replied) return stop("repondu");
  if (!isLeadOpen(lead) || ["rdv", "pas_interesse"].includes(lead.call_status)) return stop("bloque");
  const days = new Set((lead.emails_sent || []).map((e) => String(e.at).slice(0, 10)));
  if (!days.size) return { step: "premier", state: "a_faire", due: null };
  if (days.size >= MAX_SENDS) return stop("termine");
  const due = addBusinessDays(String(lead.last_email_at).slice(0, 10), FOLLOW_UP_DAYS);
  return { step: `relance${days.size}`, state: day >= due ? "a_faire" : "attente", due };
}

/** Ligne au format du suivi des envois (/api/leads/sent-emails). */
export function sentLine(lead, { subject, status = "envoyé", at }) {
  return `Date d'envoi;Email;Nom;Objet;Statut\n${String(at).slice(0, 16).replace("T", " ")};${lead.email.email};${clean(lead.recipient?.name)};${clean(subject)};${status}`;
}
