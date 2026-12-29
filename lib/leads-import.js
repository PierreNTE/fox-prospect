// Import d'un lead Salesforce en compte Fox Prospect + contrôle de santé.
import { cleanCompanyName } from "@/lib/salesforce-leads";
import { attemptsInfo } from "@/lib/call-history";
import { sentSummary } from "@/lib/sent-emails";
import { pickFact } from "@/lib/outreach";
import { checkCompanyHealth } from "@/lib/company-health";
import { normalizeSireneResult, upsertCompany } from "@/lib/sirene";
import { duplicateFlags } from "@/lib/account-merge";
import { whoToCall, pickEmail, pickRecipient, personalizeEmail, foundEmailIssue } from "@/lib/who-to-call";
import { buildCallBrief, sharedDomains } from "@/lib/call-brief";
import { computeLeadPriority, sortByPriority, isNewLead, isMissingFromLastImport } from "@/lib/lead-priority";

// Colonnes ajoutées par migration-v24 : si la migration n'est pas encore passée,
// on retombe sur le comportement v23 au lieu de casser l'import et la liste.
const V24_COLUMNS = ["sf_first_seen_at", "sf_last_seen_at"];
const isMissingColumn = (error) =>
  !!error && (error.code === "PGRST204" || error.code === "42703" || V24_COLUMNS.some((c) => (error.message || "").includes(c)));
const withoutV24 = (fields) => Object.fromEntries(Object.entries(fields).filter(([k]) => !V24_COLUMNS.includes(k)));

/** Dernier exercice publié dans `finances` de l'API Recherche d'entreprises. */
export function latestFinances(finances) {
  const years = Object.keys(finances || {}).filter((y) => /^\d{4}$/.test(y)).sort().reverse();
  for (const y of years) {
    const ca = finances[y]?.ca;
    if (ca != null && Number.isFinite(Number(ca))) return { ca: Number(ca), ca_annee: y };
  }
  return { ca: null, ca_annee: null };
}

function escapeLike(s) {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** Champs « santé » à écrire sur le compte, à partir du contrôle. */
export function healthFields(check) {
  const s = check.sirene;
  return {
    health_status: check.verdict.status,
    health_label: check.verdict.label,
    health_checked_at: new Date().toISOString(),
    health_detail: {
      siren: check.match?.siren || null,
      match_confidence: check.match?.confidence || null,
      sirene_name: s?.nom_complet || null,
      commune: s?.siege?.libelle_commune || null,
      // v34 — siège et établissement retrouvé (contrôles du brief d'appel).
      siege_cp: s?.siege?.code_postal || null,
      etab_match: (() => {
        const e = (s?.matching_etablissements || [])[0];
        return e ? { siret: e.siret || null, code_postal: e.code_postal || null, commune: e.libelle_commune || null, est_siege: !!e.est_siege } : null;
      })(),
      est_association: !!s?.complements?.est_association || /^92/.test(String(s?.nature_juridique || "")),
      naf: s?.activite_principale || null,
      effectif: s?.tranche_effectif_salarie || null,
      categorie: s?.categorie_entreprise || null,
      // v24 — données publiques utilisées par la priorité d'appel (lib/lead-priority.js).
      nature_juridique: s?.nature_juridique || null,
      etablissements: Number.isFinite(s?.nombre_etablissements_ouverts) ? s.nombre_etablissements_ouverts : null,
      ...latestFinances(s?.finances),
      date_fermeture: s?.date_fermeture || null,
      procedure: check.bodacc?.procedure || null,
      procedure_date: check.bodacc?.date || null,
      procedure_nature: check.bodacc?.nature || null,
      // Successeur (absorption, changement de nom, rachat) et société d'origine.
      successor: check.successor || null,
      predecessor: check.predecessor || null,
      // Groupe : société « personne morale » qui préside / gère (holding, mère).
      groupe: (() => {
        const pm = (s?.dirigeants || []).find((d) => d.type_dirigeant === "personne morale" && d.siren
          && /pr[ée]sident|g[ée]rant|directeur|associ/i.test(d.qualite || "") && !/commissaire/i.test(d.qualite || ""));
        return pm ? { siren: String(pm.siren).replace(/\s/g, ""), name: pm.denomination || pm.nom || "" } : null;
      })(),
      // Dirigeants légaux : premier point d'entrée dans une PME (publics au RNE).
      dirigeants: (s?.dirigeants || [])
        .filter((d) => d.type_dirigeant !== "personne morale" && (d.nom || d.prenoms))
        .filter((d) => !/commissaire/i.test(d.qualite || ""))
        .slice(0, 4)
        .map((d) => ({
          name: [d.prenoms, d.nom].filter(Boolean).join(" "), role: d.qualite || "",
          // Prénom d'usage (le premier) et nom, pour « Bonjour Prénom Nom, ».
          first: String(d.prenoms || "").trim().split(/\s+/)[0] || "", last: d.nom || "",
        })),
    },
  };
}

async function linkCompany(supabase, check) {
  if (!check.sirene) return null;
  return upsertCompany(supabase, normalizeSireneResult(check.sirene)).catch(() => null);
}

/**
 * @param {object} supabase
 * @param {{ company: string, status?: string, campaign?: string }} lead
 */
export async function importLead(supabase, lead) {
  const name = (lead.company || "").replace(/\s+/g, " ").trim().slice(0, 200);
  if (!name) return { company: lead.company, error: "nom vide" };

  // Indice de localisation : celui du nom (« ACME (Lyon) »), sinon le département
  // du code postal ou la ville du report Salesforce.
  const cleaned = cleanCompanyName(name);
  const postal = String(lead.postal || "").replace(/\s/g, "");
  const dept = /^97\d/.test(postal) ? postal.slice(0, 3) : /^\d{5}$/.test(postal) ? postal.slice(0, 2) : "";
  const hint = cleaned.hint || dept || String(lead.city || "").slice(0, 80);

  let check;
  try {
    check = await checkCompanyHealth({ ...cleaned, hint });
  } catch (e) {
    return { company: name, error: `contrôle impossible : ${e.message}` };
  }

  const companyId = await linkCompany(supabase, check);
  const fields = {
    ...healthFields(check),
    source: "salesforce",
    sf_lead_status: (lead.status || "").slice(0, 40),
    sf_campaign: (lead.campaign || "").slice(0, 80),
    ...(companyId ? { company_id: companyId } : {}),
  };
  // v36 — identifiant du lead Salesforce (rapprochement fiable d'un import à l'autre)
  // et DUNS du groupe. Jamais effacés par un import qui ne les porte pas (PDF).
  const sfLeadId = /^[A-Za-z0-9_-]{4,40}$/.test(lead.sf_lead_id || "") ? lead.sf_lead_id : "";
  const duns = String(lead.duns || "").replace(/\D/g, "").slice(0, 12);
  const v36 = { ...(sfLeadId ? { sf_lead_id: sfLeadId } : {}), ...(duns ? { sf_duns: duns } : {}) };

  const now = new Date().toISOString();
  let existing = null;
  if (sfLeadId) {
    const r = await supabase.from("accounts").select("id").eq("source", "salesforce").eq("sf_lead_id", sfLeadId).limit(1);
    if (!r.error) existing = r.data;
  }
  if (!existing?.length) {
    ({ data: existing } = await supabase
      .from("accounts")
      .select("id")
      .ilike("name", escapeLike(name))
      .limit(1));
  }
  // Même société sous un autre nom dans Salesforce (même SIREN) : on met à jour
  // le compte existant au lieu de créer un doublon.
  const siren = fields.health_detail?.siren;
  if (!existing?.length && siren) {
    ({ data: existing } = await supabase
      .from("accounts").select("id").eq("source", "salesforce")
      .eq("health_detail->>siren", siren).limit(1));
  }

  let accountId;
  let created = false;
  if (existing?.length) {
    accountId = existing[0].id;
    // sf_first_seen_at n'est pas réécrit : il garde la semaine d'apparition.
    const upd = (f) => supabase.from("accounts").update(f).eq("id", accountId);
    let { error } = await upd({ ...fields, ...v36, sf_last_seen_at: now });
    if (isMissingColumn(error)) ({ error } = await upd({ ...fields, sf_last_seen_at: now }));
    if (isMissingColumn(error)) ({ error } = await upd(fields));
    if (error) return { company: name, error: error.message };
    // Comptes importés avant la v24 : on initialise la date de première apparition.
    await supabase.from("accounts").update({ sf_first_seen_at: now }).eq("id", accountId).is("sf_first_seen_at", null);
  } else {
    // auto_watch = false : 400 leads importés ne doivent pas tous partir dans la
    // veille automatique (recherche web payante). On l'active compte par compte.
    const ins = (f) => supabase.from("accounts").insert({ name, auto_watch: false, ...f }).select("id").single();
    let { data, error } = await ins({ ...fields, ...v36, sf_first_seen_at: now, sf_last_seen_at: now });
    if (isMissingColumn(error)) ({ data, error } = await ins({ ...fields, sf_first_seen_at: now, sf_last_seen_at: now }));
    if (isMissingColumn(error)) ({ data, error } = await ins(withoutV24(fields)));
    if (error) return { company: name, error: error.message };
    accountId = data.id;
    created = true;
  }

  return {
    company: name,
    accountId,
    created,
    status: check.verdict.status,
    label: check.verdict.label,
    siren: check.match?.siren || null,
    sirene_name: check.sirene?.nom_complet || null,
    confidence: check.match?.confidence || null,
  };
}

/** Re-contrôle d'un compte existant (bouton « Revérifier »). */
export async function recheckAccount(supabase, account) {
  const check = await checkCompanyHealth(cleanCompanyName(account.name));
  const companyId = await linkCompany(supabase, check);
  const fields = { ...healthFields(check), ...(companyId ? { company_id: companyId } : {}) };
  const { error } = await supabase.from("accounts").update(fields).eq("id", account.id);
  if (error) throw new Error(error.message);
  return fields;
}

const LEAD_COLUMNS =
  "id, name, sf_lead_status, sf_campaign, health_status, health_label, health_detail, health_checked_at, call_prep, call_prep_at, created_at";
const LEAD_COLUMNS_V24 = `${LEAD_COLUMNS}, sf_first_seen_at, sf_last_seen_at, web_intel, web_intel_at, website`;
const LEAD_COLUMNS_V28 = `${LEAD_COLUMNS_V24}, call_status, call_note, recall_at, call_updated_at`;
const LEAD_COLUMNS_V29 = `${LEAD_COLUMNS_V28}, standard_phone, standard_source`;
const LEAD_COLUMNS_V31 = `${LEAD_COLUMNS_V29}, found_email, found_email_source, email_exported_at, domain`;
const LEAD_COLUMNS_V33 = `${LEAD_COLUMNS_V31}, email_opt_out, bounced_emails`;
const LEAD_COLUMNS_V34 = `${LEAD_COLUMNS_V33}, sf_paste_flags, bad_phones`;
const LEAD_COLUMNS_V36 = `${LEAD_COLUMNS_V34}, sf_lead_id, sf_duns`;

/** Contacts (account_contacts) des leads, groupés par compte. */
async function contactsByAccount(supabase, ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 200) {
    const { data } = await supabase.from("account_contacts")
      .select("id, account_id, first_name, last_name, role, phone, email, linkedin_url, source")
      .in("account_id", ids.slice(i, i + 200));
    for (const c of data || []) {
      if (!out.has(c.account_id)) out.set(c.account_id, []);
      out.get(c.account_id).push(c);
    }
  }
  return out;
}

/** Historique des appels (call_log) des leads, groupé par compte. Table absente → vide. */
async function callsByAccount(supabase, ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await supabase.from("call_log")
      .select("account_id, outcome, created_at")
      .in("account_id", ids.slice(i, i + 200))
      .order("created_at", { ascending: true })
      .limit(5000);
    if (error) return out;
    for (const c of data || []) {
      if (!out.has(c.account_id)) out.set(c.account_id, []);
      out.get(c.account_id).push({ outcome: c.outcome, at: c.created_at });
    }
  }
  return out;
}

/** Emails envoyés (email_log), groupés par compte. Table absente → vide. */
async function sentByAccount(supabase, ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await supabase.from("email_log")
      .select("account_id, to_email, sent_at, status, dedup_key")
      .in("account_id", ids.slice(i, i + 200))
      .order("sent_at", { ascending: true })
      .limit(5000);
    if (error) return out;
    for (const e of data || []) {
      if (!out.has(e.account_id)) out.set(e.account_id, []);
      out.get(e.account_id).push(e);
    }
  }
  return out;
}

/** Comptes issus de Salesforce, pour la page Leads — triés par priorité d'appel. */
export async function listSalesforceLeads(supabase, now = Date.now()) {
  const query = (cols) => supabase
    .from("accounts")
    .select(cols)
    .eq("source", "salesforce")
    .order("name", { ascending: true })
    .limit(2000);
  let { data, error } = await query(LEAD_COLUMNS_V36);
  if (isMissingColumn(error)) ({ data, error } = await query(LEAD_COLUMNS_V34));
  if (isMissingColumn(error)) ({ data, error } = await query(LEAD_COLUMNS_V33));
  if (isMissingColumn(error)) ({ data, error } = await query(LEAD_COLUMNS_V31));
  if (isMissingColumn(error)) ({ data, error } = await query(LEAD_COLUMNS_V29));
  if (isMissingColumn(error)) ({ data, error } = await query(LEAD_COLUMNS_V28));
  if (isMissingColumn(error)) ({ data, error } = await query(LEAD_COLUMNS_V24));
  if (isMissingColumn(error)) ({ data } = await query(LEAD_COLUMNS));

  const rows = data || [];
  // Date du dernier import = la plus récente date de passage d'un lead.
  const lastImportAt = rows.reduce((m, r) => (r.sf_last_seen_at && r.sf_last_seen_at > m ? r.sf_last_seen_at : m), "") || null;

  const flags = duplicateFlags(rows);
  const [byAccount, callLog, sentLog] = await Promise.all([
    contactsByAccount(supabase, rows.map((r) => r.id)).catch(() => new Map()),
    callsByAccount(supabase, rows.map((r) => r.id)).catch(() => new Map()),
    sentByAccount(supabase, rows.map((r) => r.id)).catch(() => new Map()),
  ]);
  // Email retenu par lead d'abord : il sert aussi à repérer les domaines partagés.
  const pre = rows.map((r) => {
    const email = pickEmail({ account: r, contacts: byAccount.get(r.id) || [] });
    return { r, email };
  });
  const shared = sharedDomains(pre.map(({ r, email }) => ({ ...r, email })));
  const emailOf = new Map(pre.map(({ r, email }) => [r.id, email]));
  return sortByPriority(rows.map(({ health_detail, call_prep, web_intel, ...a }) => {
    const full = { ...a, health_detail, call_prep, web_intel };
    const who = whoToCall({ account: full, contacts: byAccount.get(a.id) || [] });
    const email = emailOf.get(a.id) || null;
    // Destinataire nommé, toujours : celui de l'email s'il est nominatif, sinon
    // le meilleur interlocuteur (informatique, dirigeant…). Sans nom : pas d'email.
    const recipient = email?.name && !email.generic
      ? { name: email.name, role: email.role || "", source: email.source || "" }
      : pickRecipient(who.people);
    const question = (/Question d'ouverture : « (.+?) »/.exec(call_prep?.angle || "") || [])[1] || "";
    const b = buildCallBrief({ ...full, email, question }, { contacts: byAccount.get(a.id) || [], shared });
    return {
    brief: { verdict: b.verdict, verdict_label: b.verdict_label, verdict_color: b.verdict_color, reason: b.reason,
      anomalies: b.anomalies.map(({ code, label, detail, sf }) => ({ code, label, detail, sf })), sf_fix: b.sf_fix },
    ...a,
    // Historique des appels : tentatives, essais sans réponse d'affilée, bilan.
    calls: (callLog.get(a.id) || []).slice(-30),
    // Emails envoyés (suivi) : dernier envoi, réponse, non remis.
    ...sentSummary(sentLog.get(a.id)),
    ...attemptsInfo(callLog.get(a.id)),
    // L'essentiel pour appeler : qui, quel numéro, quelle accroche.
    contact: who.people[0] || null,
    people_count: who.people.length,
    email,
    recipient,
    email_fact: pickFact(web_intel),
    // Email trouvé par la recherche mais écarté par le contrôle qualité (autre société…).
    email_issue: foundEmailIssue(full),
    email_subject: call_prep?.messages?.email?.objet || "",
    email_body: personalizeEmail(call_prep?.messages?.email?.corps || "", recipient, { generic: !!email?.generic }),
    followup_subject: call_prep?.messages?.relance?.objet || "",
    followup_body: personalizeEmail(call_prep?.messages?.relance?.corps || "", recipient),
    standard: who.standard,
    phone_search_url: who.phone_search_url,
    hook: String(call_prep?.angle || "").split(" Question d'ouverture")[0].slice(0, 220),
    question,
    flags: flags.get(a.id) || [],
    groupe: health_detail?.groupe || null,
    intel: web_intel ? {
      site: web_intel.site?.url || null,
      phone: web_intel.phones?.[0]?.number || null,
      emails: (web_intel.emails?.generic?.length || 0) + (web_intel.emails?.named?.length || 0),
      linkedin: web_intel.socials?.linkedin || null,
      mail: web_intel.dns?.mail_provider || null,
      tech: (web_intel.tech || []).slice(0, 4).map((t) => t.label),
      contracts: web_intel.public_contracts?.length || 0,
      error: web_intel.error || null,
    } : null,
    siren: health_detail?.siren || null,
    sirene_name: health_detail?.sirene_name || null,
    commune: health_detail?.commune || null,
    etab_commune: health_detail?.etab_match?.commune || null,
    nature_juridique: health_detail?.nature_juridique || null,
    naf: health_detail?.naf || null,
    match_confidence: health_detail?.match_confidence || null,
    successor: health_detail?.successor || null,
    contacts_found: who.people.length,
    standard_phone: who.standard?.number || "",
    priority: computeLeadPriority({ ...a, health_detail }),
    is_new: isNewLead(a, now),
    missing_from_last_import: isMissingFromLastImport(a, lastImportAt),
  };
  }));
}
