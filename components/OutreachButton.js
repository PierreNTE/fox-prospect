"use client";

// « Préparer le mail » puis « Relancer » : aperçu modifiable, ouverture dans
// Outlook, puis « Je l'ai envoyé » pour suivre les relances.
import { useState } from "react";
import {
  Button, Caption1, Checkbox, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Input, Textarea,
} from "@fluentui/react-components";
import { Mail24Regular } from "@fluentui/react-icons";
import { fetchJson } from "@/lib/fetch-json";
import { buildEmail, firstSubject, mailtoHref, nextStep, sentLine } from "@/lib/outreach";

const fr = (d) => new Date(d).toLocaleDateString("fr-FR");
// Heure locale « AAAA-MM-JJTHH:MM ».
const localNow = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);

export default function OutreachButton({ lead, onSaved }) {
  const [open, setOpen] = useState(false);
  const [sender, setSender] = useState({});
  const [mail, setMail] = useState({ subject: "", body: "" });
  const [withFact, setWithFact] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  if (!lead.email?.email) return null;
  const { step, state, due } = nextStep(lead, localNow().slice(0, 10));
  if (state === "bloque") return null;

  async function prepare() {
    setError(null); setWithFact(false);
    const r = await fetchJson("/api/settings");
    const s = r.ok ? r.data.settings || {} : {};
    setSender(s);
    setMail(buildEmail(step, lead, { sender: s, withFact: false }));
    setOpen(true);
  }
  async function save(status) {
    setBusy(true); setError(null);
    const last = (lead.emails_sent || []).at(-1);
    const sent = status === "envoyé"
      ? { subject: mail.subject, at: localNow() }
      : { subject: firstSubject(lead), at: last?.at || localNow(), status };
    const r = await fetchJson("/api/leads/sent-emails", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: sentLine(lead, sent), source: "bouton mail" }),
    });
    setBusy(false);
    if (!r.ok) { setError(r.error); return; }
    setOpen(false);
    onSaved?.();
  }

  const label = step === "premier" ? "Préparer le mail" : step === "relance1" ? "Relancer" : "Dernière relance";
  return (
    <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
      {state === "a_faire" && (
        <Button size="small" appearance={step === "premier" ? "subtle" : "primary"} icon={<Mail24Regular />} onClick={prepare}>{label}</Button>
      )}
      {state === "attente" && <Caption1>Relance à partir du {fr(due)}</Caption1>}
      {state === "termine" && <Caption1>3 mails sans retour : essaie le téléphone</Caption1>}
      {state === "repondu" && <Caption1 style={{ color: "#107C10" }}>A répondu</Caption1>}
      {(lead.emails_sent || []).length > 0 && state !== "repondu" && (
        <>
          <Button size="small" appearance="transparent" disabled={busy} onClick={() => save("réponse")}>A répondu</Button>
          <Button size="small" appearance="transparent" disabled={busy}
            onClick={() => confirm("Ne plus écrire à cette société ?") && save("stop")}>Ne plus écrire</Button>
        </>
      )}
      {error && !open && <Caption1 style={{ color: "#C50F1F" }}>{error}</Caption1>}

      <Dialog open={open} onOpenChange={(_, d) => setOpen(d.open)}>
        <DialogSurface style={{ maxWidth: 640 }}>
          <DialogBody>
            <DialogTitle>{label} · {lead.name}</DialogTitle>
            <DialogContent style={{ display: "grid", gap: 8 }}>
              <Caption1>À : {lead.recipient?.name ? `${lead.recipient.name} · ` : ""}{lead.email.email} ({lead.email.confidence})</Caption1>
              {lead.hook && <Caption1>Pour toi (non envoyé) : {lead.hook}</Caption1>}
              {step === "premier" && lead.email_fact && (
                <div>
                  <Checkbox checked={withFact} label={`Ajouter l'accroche : ${lead.email_fact.sentence}`}
                    onChange={(_, d) => { setWithFact(!!d.checked); setMail(buildEmail(step, lead, { sender, withFact: !!d.checked })); }} />
                  {lead.email_fact.url && (
                    <Caption1><a href={lead.email_fact.url} target="_blank" rel="noreferrer">Vérifier la source ({lead.email_fact.source})</a></Caption1>
                  )}
                </div>
              )}
              <Input value={mail.subject} onChange={(_, d) => setMail((m) => ({ ...m, subject: d.value }))} aria-label="Objet" />
              <Textarea value={mail.body} onChange={(_, d) => setMail((m) => ({ ...m, body: d.value }))} aria-label="Message"
                resize="vertical" textarea={{ style: { minHeight: 260 } }} />
              {!sender.sender_phone && <Caption1>Ajoute ton nom et ton numéro dans Réglages pour la signature.</Caption1>}
              {error && <Caption1 style={{ color: "#C50F1F" }}>{error}</Caption1>}
            </DialogContent>
            <DialogActions>
              <Button onClick={() => setOpen(false)}>Fermer</Button>
              <Button as="a" appearance="primary" href={mailtoHref(lead.email.email, mail)}>Ouvrir dans Outlook</Button>
              <Button disabled={busy} onClick={() => save("envoyé")}>Je l&apos;ai envoyé</Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </div>
  );
}
