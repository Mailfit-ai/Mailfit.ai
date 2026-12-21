// Error messages returned by the API (shown as is by the interface). French first.
export const ERR = {
  unauthenticated: "Connectez-vous pour continuer.",
  noOrganization: "Créez d'abord votre organisation.",
  forbidden: "Votre rôle ne permet pas cette action.",
  notFound: "Introuvable.",
  workspaceNotFound: "Espace introuvable.",
  agencyOnly: "Les clients n'existent qu'en mode agence.",
  lastWorkspace: "Il faut garder au moins un espace.",
  invitationInvalid: "Cette invitation n'existe pas ou a expiré.",
  connectionNotFound: "Intégration introuvable.",
  unknownIntegration: "Intégration inconnue.",
  requiredField: "Champ requis : ",
  requiredFieldGeneric: "Un champ requis est vide.",
  onePlatform: "Un seul logiciel de newsletter par espace : retirez d'abord l'actuel.",
  notASource: "Seule une source de données se synchronise ici.",
  newsletterNotFound: "Newsletter introuvable.",
  notEditable: "Newsletter déjà lancée : elle n'est plus modifiable.",
  noAudience: "Aucun contact : connectez votre logiciel de newsletter ou une source.",
  briefFirst: "Décrivez d'abord ce que vous voulez annoncer.",
  emptyMessage: "Écrivez un message.",
  nothingToUndo: "Rien à annuler.",
  questionsOpen: "Tranchez d'abord les questions.",
  noVersion: "Ce groupe n'a pas de version.",
  oneEmail: "Une seule adresse email valide.",
  noPlatform: "Connectez d'abord votre logiciel de newsletter.",
  testUnavailable: "Votre logiciel de newsletter ne permet pas l'envoi de test par API.",
  confirmRequired: "Confirmation explicite requise.",
  countChanged: "Le nombre de destinataires a changé : relisez le récapitulatif.",
  sendBlocked: "Envoi bloqué : ",
  alreadyLaunched: "Cette newsletter a déjà été lancée.",
  nothingToResume: "Rien à reprendre.",
  unknownExclusion: "Type d'exclusion inconnu.",
  pasteNewsletter: "Collez au moins une newsletter.",
  noPastCampaigns: "Aucune campagne passée lisible chez votre fournisseur : collez une newsletter.",
  figureNotInMessage: "Un chiffre ne se valide que s'il est écrit par l'utilisateur.",
  aiPrefix: "IA : ",
  quotaExceeded: "Cet envoi dépasse les personnalisations de votre offre ce mois-ci. Retirez des versions (« pas d'envoi ») ou changez d'offre.",
  internal: "Erreur interne. Si elle revient, donnez cette référence au support : ",
  invalidInput: "Données invalides : ",
  bodyTooLarge: "Requête trop volumineuse.",
  tooManyAttempts: "Trop de tentatives de connexion pour cette adresse. Réessayez dans quelques minutes.",
  tooLong: "Texte trop long : ",
  aiTooFast: "Trop de demandes à l'IA en peu de temps. Patientez une minute puis réessayez.",
  showcaseReadOnly: "Démo en lecture seule : quittez la démo pour travailler dans votre espace.",
  showcaseMissing: "La démo est en préparation. Elle sera prête dans une minute environ.",
  demoNoAnswer: "Compte de démonstration : l'IA y rejoue des réponses enregistrées, et aucune ne correspond à cette demande.",
  aiMonthlyCap:
    "Votre organisation a atteint le plafond d'appels à l'IA de ce mois. Il repart à zéro le 1er du mois prochain ; une offre supérieure le relève.",
  oneFreeOrganization: "Vous avez déjà une organisation en offre gratuite : une nouvelle organisation demande une offre payante (sur demande pour l'instant).",
  tooManyOrganizations: "Vous avez atteint le nombre maximal d'organisations pour un même compte.",
  testLimit: "Limite d'envois de test atteinte pour cette heure. Réessayez un peu plus tard.",
  domainPattern: "Domaine invalide : lettres, chiffres, points et tirets, avec une seule étoile au plus, au début ou à la fin (par exemple *.exemple.fr).",
  unsubscribedLocked: "Une désinscription ne se supprime pas : la personne a demandé à ne plus recevoir vos emails.",
  hostRefused: "Cette adresse n'est pas joignable depuis le service.",
  invalidOption: "Valeur non proposée pour : ",
  providerChanged: "Le fournisseur d'une intégration ne change pas : ajoutez une nouvelle intégration.",
  secretRequired: "Ressaisissez la clé : l'adresse de destination a changé.",
  confirmName: "Saisissez exactement le nom de l'organisation pour confirmer.",
  sendingInProgress: "Un envoi est en cours : attendez qu'il se termine ou mettez-le en pause.",
  ownsOrganizations: "Supprimez d'abord les organisations dont vous êtes propriétaire.",
  wrongPassword: "Mot de passe incorrect.",
  noProposal: "Aucune proposition à appliquer.",
  linkNotInVersion: "Ce lien n'est pas dans la version.",
  // ---------- Sending (sender, contact book, scheduling, free plan) ----------
  noSender: "Renseignez l'adresse d'expédition (Réglages > Envoi, ou l'expéditeur de cette newsletter) avant d'envoyer un test.",
  noTestVersion: "Choisissez une version qui part : ce groupe est marqué « pas d'envoi ».",
  consentValuesRequired: "Indiquez au moins une valeur qui vaut « abonné » pour ce champ.",
  // E-commerce sources: a purchase never counts as a signup.
  commerceConsentOnly: "Pour une boutique en ligne, seul le consentement aux emails commerciaux désigne les abonnés.",
  freeQuotaShared:
    "Le quota de l'offre gratuite est commun à toutes les organisations gratuites qui envoient depuis le même domaine ou le même compte d'envoi, et il est atteint ce mois-ci. Une offre payante lève cette limite.",
  disposableEmail: "Les adresses email jetables ne permettent pas de créer un compte : utilisez votre adresse professionnelle.",
  productEmailOff: "Indisponible pour le moment.",
  scheduleTooSoon: "Choisissez une date et une heure au moins quelques minutes après maintenant.",
  scheduleInvalid: "Date ou heure invalide.",
  nothingScheduled: "Aucun envoi programmé.",
  launchInProgress: "L'envoi est en train de partir : il ne peut plus être annulé. Mettez-le en pause pour l'arrêter.",
  resumeConfirmCount: "Confirmez le nombre de destinataires pour reprendre cet envoi.",
  nothingToRetry: "Aucun échec à renvoyer.",
  nothingUncertain: "Aucun destinataire à vérifier.",
  timezoneInvalid: "Fuseau horaire inconnu.",
  badgeLocked: "Sur l'offre gratuite, la mention reste en bas des emails. Les offres payantes permettent de la retirer.",
  badgeInvalid: "Réglage de la mention invalide.",
  webhookSignature: "Signature invalide.",
  topicArnInvalid: "ARN de sujet SNS invalide (arn:aws:sns:région:compte:nom).",
  // Account intelligence and memory.
  leverNotFound: "Levier introuvable.",
  leverNameRequired: "Donnez un nom au levier.",
  leverTextRequired: "Décrivez le levier en une phrase.",
  leverAiDelete: "Ce levier vient de vos données : coupez-le plutôt que de le supprimer.",
  leverImpossible: "Ce levier ne se traduit pas sur vos données : ",
  tooManyLevers: "Nombre maximal de leviers ajoutés atteint.",
  memoryNotFound: "Élément de mémoire introuvable.",
  memoryTextRequired: "Écrivez le texte à retenir.",
  memoryFull: "La mémoire de cet espace est pleine : supprimez des éléments anciens.",
  memoryPersonalData: "La mémoire ne garde pas de données personnelles (adresse email, téléphone).",
  memoryDuplicate: "C'est déjà en mémoire.",
  siteUrlInvalid: "Adresse de site invalide.",
  siteConsumerDomain: "Ce domaine est celui d'une messagerie, pas de votre site : saisissez l'adresse de votre site.",
  siteUnreachable: "Le site n'a pas pu être lu : ",
  unknownStyle: "Style inconnu.",
  // Versions, single version, each reader's local time.
  regroupFailed: "L'IA n'a pas pu redécouper vos lecteurs en plus de groupes. Réessayez, ou dites dans le fil ce qui doit changer.",
  cohortLocked: "Ce groupe est refusé : rétablissez-le d'abord.",
  refuseTarget: "Groupe de destination introuvable.",
  holdoutUnavailable: "La version unique demande au moins {n} lecteurs.",
  timingUnavailable: "Ce mode d'envoi n'est pas possible avec votre logiciel d'envoi.",
  contactNotFound: "Personne introuvable dans vos contacts.",
  // Disconnected integrations.
  connectionDisconnected: "Cette intégration est déconnectée : reconnectez-la d'abord.",
  connectionNotDisconnected: "Cette intégration est déjà connectée.",
} as const;

// Connection errors of an integration, without technical detail.
export const CONNECTION_ERRORS = {
  hostNotFound: "Adresse introuvable : vérifiez l'hôte ou la région saisis.",
  unreachable: "Le service ne répond pas à cette adresse : vérifiez-la, ou réessayez dans quelques minutes.",
  timeout: "Le service a mis trop de temps à répondre. Réessayez dans quelques minutes.",
  tls: "Connexion sécurisée impossible avec ce service (certificat refusé).",
  badCredentials: "Identifiants refusés : vérifiez la clé saisie.",
  forbidden: "Cette clé n'a pas les droits nécessaires : donnez-lui les autorisations indiquées dans l'aide.",
  generic: "Le service a refusé la demande.",
} as const;

// Pause reasons of a send (stored code, displayed message).
export const PAUSE_REASONS: Record<string, string> = {
  manual: "Envoi mis en pause par un membre de l'équipe.",
  account:
    "Votre compte d'envoi a refusé l'envoi (quota du jour, expéditeur non vérifié ou compte suspendu). Corrigez chez votre fournisseur puis reprenez : personne n'a été perdu.",
  rate: "Votre fournisseur limite le débit en ce moment. Reprenez dans quelques minutes : personne n'a été perdu.",
  badge: "La mention imposée par l'offre gratuite manquait dans l'email : l'envoi s'est arrêté avant de partir.",
  unsubscribe: "Le lien de désinscription manquait dans l'email : l'envoi s'est arrêté avant de partir.",
  failed: "Un groupe n'a pas pu être préparé chez votre fournisseur. Reprenez pour réessayer.",
  error: "L'envoi s'est arrêté sur une erreur. Reprenez pour réessayer.",
  restart: "Le service a redémarré pendant l'envoi. Reprenez : les destinataires déjà servis ne recevront rien de plus.",
  uncertain: "Quelques envois sont incertains (coupure ou délai dépassé) : vérifiez-les chez votre fournisseur avant de décider.",
  images: "Une image intégrée à l'email n'a pas pu être lue : l'envoi s'est arrêté avant de partir.",
  // Key revoked or rejected during sync, integration disconnected.
  integrationRevoked:
    "Votre logiciel d'envoi refuse la clé enregistrée (révoquée ou expirée). Remplacez la clé dans Réglages > Intégrations, puis reprenez : personne n'a été perdu.",
  integrationDisconnected: "Le logiciel d'envoi de cette newsletter a été déconnecté. Reconnectez-le dans Réglages > Intégrations, puis reprenez.",
  author: "La personne qui a programmé cet envoi n'a plus accès à cet espace : rien n'est parti. Relisez la newsletter, puis reprenez si vous le souhaitez.",
  listGrew: "La liste a grossi de {n} contacts depuis votre confirmation : rien n'est parti. Relisez le nombre de destinataires, puis reprenez.",
  providerCheck:
    "Votre fournisseur n'a pas confirmé l'ordre d'envoi d'une campagne (panne ou délai dépassé) : elle a peut-être déjà été envoyée. Reprenez dans quelques minutes : nous vérifierons d'abord chez votre fournisseur si elle est partie, et ne la renverrons que si elle est restée en brouillon.",
};

export function pauseMessage(code: string | null | undefined): string | null {
  if (!code) return null;
  const [key, detail] = code.split("|");
  const base = PAUSE_REASONS[key] ?? PAUSE_REASONS.error;
  // A detail expected in the text ("{n}") takes its place there; otherwise it follows in parentheses.
  if (base.includes("{n}")) return base.replace("{n}", detail ?? "");
  return detail ? `${base} (${detail})` : base;
}

// Public unsubscribe page (direct send), in the language of the version sent.
const UNSUB_FR = {
  htmlTitle: "Désinscription",
  thisSender: "cet expéditeur",
  confirmTitle: "Se désinscrire",
  confirmText: "{brand} ne vous enverra plus aucun email.",
  confirmButton: "Me désinscrire",
  doneTitle: "Vous êtes désinscrit",
  doneText: "Vous ne recevrez plus nos emails. Cette demande est prise en compte immédiatement.",
  mistake: "Une erreur ?",
  resubscribeButton: "Me réinscrire",
  resubscribedTitle: "Vous êtes réinscrit",
  resubscribedText: "Vous recevrez à nouveau nos emails.",
  unknownTitle: "Lien inconnu",
  unknownText: "Ce lien de désinscription n'est pas valide. Répondez simplement à l'email reçu pour demander votre désinscription.",
  // Categories: the email comes from a category, the reader chooses what they no longer want to receive.
  manageTitle: "{brand} : vos emails",
  fromCategory: "Cet email fait partie de la catégorie « {category} ».",
  stopCategory: "Ne plus recevoir : {category}",
  stopAll: "Ne plus rien recevoir",
  choicesTitle: "Choisir ce que vous recevez",
  save: "Enregistrer mes choix",
  categoryDone: "C'est fait : vous ne recevrez plus les emails « {category} ».",
  undo: "Annuler",
  categoryBack: "C'est fait : vous recevez de nouveau les emails « {category} ».",
  saved: "Vos choix sont enregistrés.",
  allDone: "C'est fait : {brand} ne vous enverra plus aucun email.",
  allOff: "{brand} ne vous envoie plus aucun email.",
  resubscribeAll: "Recevoir de nouveau les emails",
  resubscribedAll: "C'est fait : {brand} vous enverra de nouveau ses emails, selon vos choix ci-dessous.",
  tooFast: "Trop de demandes en peu de temps. Réessayez dans une minute.",
};
export const UNSUB_PAGES: Record<string, typeof UNSUB_FR> = {
  fr: UNSUB_FR,
  en: {
    htmlTitle: "Unsubscribe",
    thisSender: "this sender",
    confirmTitle: "Unsubscribe",
    confirmText: "You will no longer receive any email from {brand}.",
    confirmButton: "Unsubscribe me",
    doneTitle: "You are unsubscribed",
    doneText: "You will no longer receive our emails. This takes effect immediately.",
    mistake: "Was this a mistake?",
    resubscribeButton: "Subscribe again",
    resubscribedTitle: "You are subscribed again",
    resubscribedText: "You will receive our emails again.",
    unknownTitle: "Unknown link",
    unknownText: "This unsubscribe link is not valid. Simply reply to the email you received to ask to be unsubscribed.",
    manageTitle: "Your emails from {brand}",
    fromCategory: 'This email belongs to the "{category}" category.',
    stopCategory: "Stop receiving: {category}",
    stopAll: "Stop receiving everything",
    choicesTitle: "Choose what you receive",
    save: "Save my choices",
    categoryDone: 'Done: you will no longer receive "{category}" emails.',
    undo: "Undo",
    categoryBack: 'Done: you will receive "{category}" emails again.',
    saved: "Your choices are saved.",
    allDone: "Done: you will no longer receive any email from {brand}.",
    allOff: "You no longer receive any email from {brand}.",
    resubscribeAll: "Receive emails again",
    resubscribedAll: "Done: you will receive emails from {brand} again, according to the choices below.",
    tooFast: "Too many requests in a short time. Please try again in a minute.",
  },
};
export function unsubPage(lang: string | null | undefined) {
  return (
    UNSUB_PAGES[
      String(lang ?? "")
        .slice(0, 2)
        .toLowerCase()
    ] ??
    UNSUB_PAGES.en ??
    UNSUB_FR
  );
}
// Reasons stored by the server (contact history, exclusions): codes, translated by
// the interface (web/src/i18n). Shape "@code" or "@code|detail".
export const REASON = {
  oneClick: "@oneClick",
  page: "@unsubscribePage",
  resubscribed: "@resubscribed",
  bounce: "@bounce",
  complaint: "@complaint",
  exclusion: "@exclusion",
  rule: (label: string) => `@rule|${label}`,
  consentWithdrawn: (label: string) => `@consentWithdrawn|${label}`,
  // Consent to marketing emails given through the API (contact, event) or by a workflow set up for it.
  consent: (label: string) => `@consent|${label}`,
  // Never tried on a real account (unverified): unsubscribe received from the sending tool (webhook).
  providerUnsubscribe: "@providerUnsubscribe",
} as const;

// Errors from a provider (third-party API): one short message per HTTP status, never its raw response.
export function providerHttpError(status: number): string {
  if (status === 401) return PROVIDER_HTTP.unauthorized;
  if (status === 403) return PROVIDER_HTTP.forbidden;
  if (status === 404) return PROVIDER_HTTP.notFound;
  if (status === 429) return PROVIDER_HTTP.tooMany;
  if (status >= 500) return PROVIDER_HTTP.unavailable;
  return PROVIDER_HTTP.other.replace("{status}", String(status));
}

// Pre-send checks: one clear message per check. block = the send does not go out; warn = to check.
export const CHECK_TEXT: Record<string, string> = {
  noCategory: "Choisissez la catégorie de cette newsletter : vos lecteurs peuvent se désinscrire d'une catégorie seulement.",
  noPlatform: "Connectez votre logiciel de newsletter (Réglages > Intégrations).",
  noFrom: "Renseignez une adresse d'expédition valide.",
  senderConsumerDomain:
    "Une adresse {domain} ne peut pas servir d'expéditeur : votre logiciel d'envoi exige un domaine à vous, vérifié chez lui. Utilisez l'adresse de votre entreprise.",
  senderNotVerified: "L'adresse {email} n'est pas vérifiée chez {provider} : vérifiez-la (ou son domaine) chez votre fournisseur, sinon il refusera l'envoi.",
  senderUnknown: "Impossible de lire les expéditeurs vérifiés chez votre fournisseur : assurez-vous que {email} y est vérifiée.",
  spfMissing: "Votre domaine {domain} n'a pas d'enregistrement SPF : des messageries risquent de classer vos emails en indésirables.",
  spfOther: "Le SPF de {domain} ne mentionne pas votre logiciel d'envoi : ajoutez l'inclusion qu'il indique.",
  dkimMissing: "Aucune signature DKIM trouvée pour {domain} chez votre logiciel d'envoi : activez-la (Gmail et Yahoo l'exigent).",
  dmarcMissing:
    "Votre domaine {domain} n'a pas d'enregistrement DMARC : Gmail et Yahoo l'exigent pour les envois en nombre. Ajoutez au moins « v=DMARC1; p=none ».",
  sesSandbox:
    "Votre compte Amazon SES est encore en bac à sable : il n'envoie qu'aux adresses vérifiées, 200 par jour. Demandez l'accès production dans la console SES.",
  accountPaused: "Votre compte d'envoi est suspendu ou en pause chez le fournisseur : rétablissez-le avant d'envoyer.",
  accountQuota:
    "Votre compte d'envoi peut encore envoyer {left} emails dans les 24 heures, pour {count} destinataires. Augmentez la limite chez votre fournisseur ou attendez.",
  noSubscriberRule: "Indiquez qui est abonné (Réglages > Envoi, « Qui reçoit vos emails ») : sans cela, rien ne part en envoi direct.",
  openQuestions: "Répondez d'abord aux questions sur les groupes.",
  noRecipients: "Aucun destinataire : tous les groupes sont vides ou marqués « pas d'envoi ».",
  missingVersions: "Des groupes qui partent n'ont pas encore de version.",
  noSubject: "{cohort} : l'objet est vide.",
  noPreheader: "{cohort} : le texte d'aperçu est vide (il s'affiche après l'objet dans la boîte de réception).",
  versionWithoutUnsubscribe: "{cohort} : le lien de désinscription manque.",
  unvalidatedFigures: "Des chiffres calculés par l'IA attendent votre validation.",
  unvalidatedLinks: "Des liens vers des domaines inconnus attendent votre validation.",
  htmlTooHeavy: "{cohort} : l'email pèse {kb} Ko ; Gmail coupe au-delà de 102 Ko (« Message tronqué ») et masque la désinscription.",
  htmlHeavy: "{cohort} : l'email pèse {kb} Ko, proche de la limite de Gmail (102 Ko).",
  imageWithoutAlt: "{cohort} : {n} image(s) sans texte alternatif (affiché quand les images sont bloquées).",
  mergeWithoutFallback: "{cohort} : le champ {field} n'a pas de valeur de repli ; il disparaît quand la personne ne l'a pas.",
  mergeUnknownField: "{cohort} : le champ {field} n'existe pas chez votre fournisseur ; la valeur de repli sera utilisée pour tout le monde.",
  noPostalAddress: "Le pied de page ne semble pas contenir d'adresse postale (Marque > pied de page) : la loi l'exige pour un email commercial.",
  linkBroken: "{cohort} : le lien {url} ne répond pas ({status}).",
  badgeMissing: "La mention imposée par l'offre gratuite manque dans {cohort}.",
  alreadyLaunched: "Cette newsletter a déjà été lancée.",
  quotaExceeded: "Cet envoi dépasse les personnalisations de votre offre ce mois-ci.",
  freeQuotaShared:
    "Le quota gratuit est commun aux organisations gratuites qui envoient depuis le même domaine ou le même compte d'envoi, et il est atteint ce mois-ci. Une offre payante lève cette limite.",
  // Each reader's local time and single version.
  timingUnavailable: "{reason}",
  missingHoldoutVersion: "La version unique n'est pas encore écrite : demandez-la dans le fil, ou coupez la version unique.",
  // Weight of the images placed in a version.
  imagesHeavy: "{cohort} : les images pèsent {kb} Ko ; au-delà de {max} Ko, l'email s'affiche lentement sur mobile.",
  // Self-hosted edition: links and images that would point to this computer.
  localUnsubscribe:
    "Le lien de désinscription mènerait à cet ordinateur ({url}), que vos lecteurs ne peuvent pas joindre. Renseignez une adresse publique (Réglages > Envoi), ou envoyez par un logiciel qui gère lui-même la désinscription (Brevo, Mailchimp...).",
  localImages:
    "{cohort} : les images seraient chargées depuis cet ordinateur ({url}), que vos lecteurs ne peuvent pas joindre. Renseignez une adresse publique (Réglages > Envoi) ou retirez les images.",
  localWebhooks:
    "Sans adresse publique, les rebonds et les plaintes de votre logiciel d'envoi n'arrivent pas jusqu'ici. Renseignez une adresse publique (Réglages > Envoi), ou envoyez par Amazon SES.",
  localImagesTooHeavy: "{cohort} : les images intégrées à l'email pèsent {kb} Ko, au-delà de {max} Ko. Allégez-les ou retirez-en.",
  localUnsubscribeTags: "{cohort} : {n} liens de désinscription dans l'email ; sans adresse publique, {max} au plus.",
  localFeedback: "Sans adresse publique : désinscription hébergée par {provider} ; désinscriptions, rebonds et plaintes relevés toutes les {minutes} minutes.",
  localSesContactList: "Aucune liste de contacts dans votre compte Amazon SES : créez-en une dans la console SES.",
  localSesEasyDkim: "Le domaine {domain} n'est pas signé par Easy DKIM dans Amazon SES : la désinscription gérée par SES l'exige.",
  localSesSuppression:
    "La liste de suppression de votre compte Amazon SES doit retenir les rebonds et les plaintes : cochez les deux motifs dans la console SES.",
  localProviderUnreadable: "Impossible de lire {what} chez votre logiciel d'envoi : vérifiez la clé et ses autorisations.",
  badgeRequired: "La mention « Personnalisé avec {product} » manque dans {cohort}.",
};

// Why a send time mode is not possible (shown as is).
export const TIMING_REASONS: Record<string, string> = {
  manual: "{name} : vous envoyez chaque brouillon vous-même, en une fois. L'heure de chacun demande un envoi que {product} déclenche.",
  campaignsBest:
    "{name} envoie chaque campagne d'un bloc : le meilleur moment de chacun demanderait presque une campagne par personne. Il demande l'envoi direct (Amazon SES ou Resend).",
  tooManyCampaigns: "{name} : il faudrait {n} campagnes (une par version et par fuseau), au-delà de {max}.",
  noPlatform: "Connectez d'abord votre logiciel d'envoi.",
};

// ---------- Integrations ----------
// End of the connectors' error messages (the beginning names the operation).
export const CONNECTOR_TEXT = {
  timeout: "délai dépassé",
  network: "connexion impossible",
  unreadable: "réponse illisible",
} as const;

// Cause of a connection or sync error, shown to the client (ErrorReason of the connectors).
export const CONNECTION_REASONS: Record<string, string> = {
  credentials: "La clé est refusée : elle a peut-être été révoquée ou mal copiée. Remplacez-la.",
  permissions: "La clé n'a pas tous les droits nécessaires. Ajoutez ceux indiqués dans l'aide, puis testez à nouveau.",
  rate: "Le service limite le nombre de requêtes en ce moment. La prochaine synchronisation réessaiera.",
  quota: "Le quota de votre compte chez ce service est atteint.",
  notFound: "Un identifiant saisi (liste, projet, segment) est introuvable chez ce service.",
  unavailable: "Le service est momentanément indisponible. La prochaine synchronisation réessaiera.",
  timeout: CONNECTION_ERRORS.timeout,
  network: CONNECTION_ERRORS.unreachable,
  invalid: "Le service a refusé la demande.",
};

// Errors specific to sources (reading the data).
export const SOURCE_ERRORS = {
  mongoWriteRole: "Cet utilisateur MongoDB peut modifier la base ({actions}). Créez un utilisateur avec le seul rôle « read » sur cette base.",
  mongoNoUser: "Connectez-vous avec un utilisateur MongoDB dédié, qui n'a que le rôle « read » sur cette base.",
  mongoNoCollection: "Collection introuvable ou non lisible avec cet utilisateur.",
  mongoNoEmailField: "Le champ email est obligatoire dans la correspondance des champs.",
  csvTooManyRows: "Le fichier dépasse {max} lignes : découpez-le en plusieurs fichiers.",
  csvTooManyColumns: "Le fichier dépasse {max} colonnes.",
  csvTooBig: "Le fichier dépasse {max} Mo : découpez-le en plusieurs fichiers.",
  csvNoEmail: "Aucune colonne d'adresses email reconnue.",
  csvEmpty: "Le fichier est vide.",
  posthogPersonalKey: "Utilisez une clé personnelle PostHog (elle commence par phx_), pas la clé publique du projet.",
  stripeSecretKey: "Utilisez une clé restreinte en lecture (rk_live_) ou une clé secrète, pas la clé publique (pk_).",
  // ---------- E-commerce sources ----------
  shopifyHost: "Indiquez l'adresse en .myshopify.com de votre boutique (Paramètres, Domaines).",
  shopifyCredentials:
    "Identifiants refusés par Shopify. Vérifiez l'identifiant client, le secret client et que l'application est installée sur cette boutique.",
  shopifyScopes: "L'application Shopify n'a pas tous les droits de lecture nécessaires, ou l'accès aux données client protégées n'est pas demandé.",
  shopifyBulk: "Shopify refuse la lecture en masse. Activez l'accès aux requêtes en masse de l'application dans le Dev Dashboard.",
  shopUrl: "Adresse de la boutique invalide. Indiquez son adresse complète, par exemple https://boutique.example.",
  shopUrlHttps: "L'adresse de la boutique doit commencer par https://.",
  shopUrlBlocked: "Cette adresse ne mène pas à une boutique en ligne joignable depuis Internet.",
  shopUrlRedirect: "La boutique renvoie vers une autre adresse. Indiquez l'adresse exacte affichée dans le navigateur.",
  wooCredentials: "Indiquez la clé client (ck_) et le secret client (cs_) de l'API REST de WooCommerce.",
  wooNotFound: "API WooCommerce introuvable à cette adresse. Vérifiez l'adresse et que les permaliens ne sont pas « simples ».",
  prestashopKey: "Indiquez la clé du service web PrestaShop.",
  prestashopNotFound: "Service web PrestaShop introuvable à cette adresse. Vérifiez l'adresse et que le service web est activé.",
} as const;

// Images: import errors.
export const IMAGE_ERRORS = {
  type: "Format non accepté : utilisez une image PNG, JPEG ou GIF.",
  tooHeavy: "Image trop lourde après compression ({kb} Ko, au plus {max} Ko).",
  tooLarge: "Image trop grande ({w} × {h} pixels).",
  altMissing: "Ajoutez un texte alternatif.",
  notFound: "Image introuvable.",
  quota: "Cet espace a atteint {max} images : supprimez celles qui ne servent plus.",
  inUse: "Cette image sert encore, comme logo ou dans une version : retirez-la d'abord.",
  // Images in versions.
  tooMany: "Cette newsletter a déjà {max} images.",
  badPosition: "Emplacement d'image inconnu.",
  badVersion: "Version introuvable dans cette newsletter.",
} as const;

// ---------- Requests for upcoming integrations ----------
export const INTEREST_TEXT = {
  alert: "Demande d'intégration : {provider}, compte {account}, volume {volume}",
  noVolume: "non indiqué",
  // Declared volumes (INTEREST.volumes), for the alert message and the internal list.
  volumes: {
    lt10k: "moins de 10 000 par mois",
    "10k-100k": "10 000 à 100 000 par mois",
    "100k-1m": "100 000 à 1 million par mois",
    gt1m: "plus d'un million par mois",
  } as Record<string, string>,
  notice: "{provider} se connecte maintenant à {product}.",
  notSoon: "Cette intégration n'est pas à venir.",
  // Free-form request "Mon outil n'y est pas" (my tool is not listed).
  otherRequired: "Indiquez le nom de votre outil.",
  otherName: "Autre outil",
  csvHeader: ["Outil", "Nom saisi", "Date", "Espace", "Organisation", "Offre", "Volume", "Email"],
} as const;
// ---------- Accounts, team, client workspaces, exclusions, plan, product emails ----------

// Rejections specific to accounts, workspaces and the newsletter list.
export const ACCOUNT_ERR = {
  nameRequired: "Indiquez un nom.",
  clientNameTaken: "Un client porte déjà ce nom.",
  lastWorkspace: "Une agence garde au moins un client.",
  workspaceSending: "Un envoi de ce client est en cours : attendez qu'il se termine ou mettez-le en pause.",
  companyNeedsOneWorkspace: "Pour passer en entreprise, gardez un seul client : supprimez ou regroupez d'abord les autres.",
  confirmClientName: "Saisissez exactement le nom du client pour confirmer.",
  localeUnknown: "Langue inconnue.",
  planUnknown: "Offre inconnue.",
  planSame: "C'est déjà votre offre.",
  planPending: "Une demande de changement d'offre est déjà en attente.",
  noPendingPlan: "Aucune demande en attente.",
  emailSame: "C'est déjà votre adresse.",
  invalidEmail: "Cette adresse email n'est pas valide.",
  passwordTooShort: "Mot de passe trop court : {n} caractères minimum.",
  notArchivable: "Seuls les brouillons et les newsletters envoyées s'archivent.",
  alreadyMember: "Cette personne fait déjà partie de l'organisation.",
  organizationNotFound: "Organisation introuvable.",
  devOnly: "Réservé au développement.",
  invalidExclusionEmail: "Adresse email invalide",
  invalidExclusionDomain: "Domaine invalide",
  copyOf: "Copie de {name}",
  defaultNewsletterName: "Newsletter du {date}",
  numbered: "{name} ({n})",
  inviteLimit: "Trop d'invitations envoyées pour l'instant. Réessayez dans une heure.",
  verifyEmailFirst: "Confirmez d'abord votre adresse email (lien reçu à l'inscription) pour inviter quelqu'un.",
  tooManyEmails: "Trop d'emails demandés pour cette adresse. Réessayez dans une heure.",
} as const;

// Better Auth messages (English) translated by code, on the server: the interface and the API receive French.
// A code missing here gets `fallback` (never the English text).
export const AUTH_ERRORS: Record<string, string> = {
  INVALID_EMAIL_OR_PASSWORD: "Email ou mot de passe incorrect.",
  INVALID_PASSWORD: "Mot de passe incorrect.",
  USER_ALREADY_EXISTS: "Un compte existe déjà avec cette adresse. Connectez-vous.",
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: "Un compte existe déjà avec cette adresse. Connectez-vous.",
  INVALID_EMAIL: "Cette adresse email n'est pas valide.",
  PASSWORD_TOO_SHORT: "Ce mot de passe est trop court.",
  PASSWORD_TOO_LONG: "Ce mot de passe est trop long.",
  INVALID_TOKEN: "Ce lien n'est pas valable ou a déjà servi.",
  TOKEN_EXPIRED: "Ce lien a expiré : demandez-en un nouveau.",
  TOKEN_USED: "Ce lien a déjà servi : demandez-en un nouveau.",
  EMAIL_NOT_VERIFIED: "Confirmez d'abord votre adresse : un nouveau lien vient de partir dans votre boîte de réception.",
  EMAIL_ALREADY_VERIFIED: "Cette adresse est déjà confirmée.",
  USER_NOT_FOUND: "Ce lien n'est pas valable ou a déjà servi.",
  SESSION_EXPIRED: "Votre session a expiré : reconnectez-vous.",
  CREDENTIAL_ACCOUNT_NOT_FOUND: "Ce compte n'a pas de mot de passe.",
  FAILED_TO_CREATE_USER: "Le compte n'a pas pu être créé. Réessayez.",
  TOO_MANY_REQUESTS: "Trop de tentatives. Réessayez dans {minutes} min.",
  USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION: "Cette personne fait déjà partie de l'organisation.",
  USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION: "Cette personne a déjà une invitation en attente.",
  YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER: "L'organisation doit garder au moins un propriétaire.",
  YOU_CANNOT_LEAVE_THE_ORGANIZATION_WITHOUT_AN_OWNER: "L'organisation doit garder au moins un propriétaire.",
  INVITATION_NOT_FOUND: "Cette invitation n'existe pas ou a expiré.",
  YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION: "Cette invitation est adressée à une autre adresse email.",
  EMAIL_VERIFICATION_REQUIRED_BEFORE_ACCEPTING_OR_REJECTING_INVITATION: "Confirmez d'abord votre adresse email.",
  EMAIL_VERIFICATION_REQUIRED_FOR_INVITATION: "Confirmez d'abord votre adresse email.",
  MEMBER_NOT_FOUND: "Membre introuvable.",
  TEAM_NOT_FOUND: "Client introuvable.",
  ORGANIZATION_NOT_FOUND: "Organisation introuvable.",
  USER_IS_NOT_A_MEMBER_OF_THE_ORGANIZATION: "Vous ne faites pas partie de cette organisation.",
  YOU_ARE_NOT_ALLOWED_TO_INVITE_USER_WITH_THIS_ROLE: "Votre rôle ne permet pas d'inviter avec ce rôle.",
  UNABLE_TO_REMOVE_LAST_TEAM: "Une agence garde au moins un client.",
  INVITATION_LIMIT_REACHED: "Nombre maximal d'invitations atteint.",
  ORGANIZATION_MEMBERSHIP_LIMIT_REACHED: "Nombre maximal de membres atteint.",
  fallback: "La demande a été refusée.",
};

// Product emails: one dictionary per language, same shape. Only French exists for now;
// a missing or incomplete language falls back to French (server/mail/templates.ts).
export const PRODUCT_EMAIL_KINDS = [
  "verifyEmail",
  "accountExists",
  "resetPassword",
  "passwordChanged",
  "invitation",
  // Invitation whose organization or inviter name cannot be reused as is ("une équipe", a team).
  "invitationTeam",
  "changeEmail",
  "emailChangeNotice",
  "sendPaused",
  "sendDone",
  "sendAttention",
  // Billing (owners and admins).
  "paymentFailed",
  "backToFree",
  // Daily digest of integration requests (product team, INTEREST_DIGEST_TO).
  "interestDigest",
  // Enrichment: usage threshold crossed, service refusal (product team, ADMIN_EMAILS).
  "enrichAlert",
  "enrichRefused",
  // Workflows and transactional emails: circuit breaker of automatic sends (organization owners).
  "automationPaused",
] as const;
export type ProductEmailKind = (typeof PRODUCT_EMAIL_KINDS)[number];

export interface ProductEmailText {
  subject: string;
  preheader: string;
  title: string;
  // Paragraphs, in order. Variables in curly braces.
  body: string[];
  button?: string;
  // Line under the button (link validity, send figures).
  note?: string;
  // Last line: what to do if it was not you.
  ignore?: string;
}

export interface ProductEmailDictionary {
  greeting: string;
  greetingNoName: string;
  linkFallback: string;
  footer: string;
  footerWhy: string;
  // Labels of the links to the legal pages (footer of each email).
  legal: { notice: string; privacy: string; terms: string };
  roles: Record<string, string>;
  emails: Record<ProductEmailKind, ProductEmailText>;
}

export const PRODUCT_EMAILS: Partial<Record<string, ProductEmailDictionary>> & { fr: ProductEmailDictionary } = {
  fr: {
    greeting: "Bonjour {name},",
    greetingNoName: "Bonjour,",
    linkFallback: "Le bouton ne s'ouvre pas ? Copiez cette adresse dans votre navigateur :",
    footer: "{product} : une newsletter, une version par type de lecteur.",
    footerWhy: "Email envoyé par {product} au sujet de votre compte.",
    legal: { notice: "Mentions légales", privacy: "Politique de confidentialité", terms: "Conditions d'utilisation et de vente" },
    roles: { owner: "propriétaire", admin: "administrateur", member: "membre" },
    emails: {
      verifyEmail: {
        subject: "Confirmez votre adresse email",
        preheader: "Un clic pour ouvrir votre compte {product}.",
        title: "Confirmez votre adresse",
        body: ["Un clic sur le bouton confirme votre adresse et ouvre votre compte {product}."],
        button: "Confirmer mon adresse",
        note: "Ce lien sert une seule fois, pendant {hours} heures.",
        ignore: "Vous n'avez pas créé de compte ? Ignorez cet email : rien ne se passera.",
      },
      accountExists: {
        subject: "Une inscription avec votre adresse",
        preheader: "Vous avez déjà un compte {product}.",
        title: "Vous avez déjà un compte",
        body: [
          "Une inscription à {product} vient d'être tentée avec cette adresse. Elle a déjà un compte : connectez-vous avec votre mot de passe.",
          "Mot de passe oublié ? Choisissez-en un nouveau depuis la page de connexion.",
        ],
        button: "Se connecter",
        ignore: "Ce n'était pas vous ? Ignorez cet email : votre compte ne change pas.",
      },
      resetPassword: {
        subject: "Choisissez un nouveau mot de passe",
        preheader: "Le lien pour changer votre mot de passe {product}.",
        title: "Nouveau mot de passe",
        body: ["Un nouveau mot de passe a été demandé pour votre compte {product}."],
        button: "Choisir un mot de passe",
        note: "Ce lien sert une seule fois, pendant {minutes} minutes. Les sessions ouvertes se fermeront.",
        ignore: "Ce n'était pas vous ? Ignorez cet email : votre mot de passe ne change pas.",
      },
      passwordChanged: {
        subject: "Votre mot de passe a changé",
        preheader: "Le mot de passe de votre compte {product} vient de changer.",
        title: "Mot de passe changé",
        body: ["Le mot de passe de votre compte {product} vient de changer. Les autres sessions ont été fermées."],
        button: "Se connecter",
        ignore: "Ce n'était pas vous ? Choisissez tout de suite un nouveau mot de passe depuis la page de connexion.",
      },
      invitation: {
        subject: "{inviter} vous invite sur {product}",
        preheader: "Rejoindre {org} sur {product}.",
        title: "Rejoindre {org}",
        body: ["{inviter} vous invite à rejoindre {org} sur {product}, comme {role}."],
        button: "Voir l'invitation",
        note: "L'invitation expire le {date}.",
        ignore: "Vous ne connaissez pas {org} ? Ignorez cet email.",
      },
      invitationTeam: {
        subject: "Invitation à rejoindre une équipe sur {product}",
        preheader: "Une équipe vous invite sur {product}.",
        title: "Rejoindre une équipe",
        body: ["Une équipe vous invite à la rejoindre sur {product}, comme {role}."],
        button: "Voir l'invitation",
        note: "L'invitation expire le {date}.",
        ignore: "Vous n'attendiez pas cette invitation ? Ignorez cet email.",
      },
      changeEmail: {
        subject: "Confirmez votre nouvelle adresse",
        preheader: "Un clic pour vous connecter à {product} avec cette adresse.",
        title: "Nouvelle adresse",
        body: ["Un clic sur le bouton fait de {email} votre adresse de connexion à {product}."],
        button: "Confirmer cette adresse",
        note: "Ce lien sert une seule fois, pendant {hours} heures.",
        ignore: "Vous n'avez rien demandé ? Ignorez cet email : rien ne change.",
      },
      emailChangeNotice: {
        subject: "Changement d'adresse demandé",
        preheader: "Votre adresse de connexion {product} va peut-être changer.",
        title: "Changement d'adresse demandé",
        body: ["Votre compte {product} doit passer de {old} à {new}.", "Rien ne change tant que le lien envoyé à {new} n'est pas ouvert."],
        ignore: "Ce n'était pas vous ? Connectez-vous et changez votre mot de passe tout de suite.",
      },
      sendPaused: {
        subject: "Envoi en pause : {newsletter}",
        preheader: "{sent} emails partis sur {total}.",
        title: "L'envoi est en pause",
        body: ["L'envoi de « {newsletter} » ({workspace}) s'est mis en pause.", "{reason}"],
        button: "Ouvrir la newsletter",
        note: "{sent} emails partis sur {total}. Personne ne reçoit deux fois à la reprise.",
      },
      sendDone: {
        subject: "Envoyée : {newsletter}",
        preheader: "{sent} emails partis.",
        title: "Votre newsletter est partie",
        body: ["« {newsletter} » ({workspace}) est envoyée.", "Les ouvertures et les clics arrivent dans les statistiques au fil des heures."],
        button: "Voir les statistiques",
        note: "{sent} emails partis sur {total}.",
      },
      sendAttention: {
        subject: "À vérifier : {newsletter}",
        preheader: "Des envois sont incertains.",
        title: "Des envois sont à vérifier",
        body: [
          "L'envoi de « {newsletter} » ({workspace}) est terminé, mais certains emails n'ont pas été confirmés par votre logiciel d'envoi.",
          "Vérifiez-les chez lui, puis indiquez ce qui s'est passé : rien ne repart tout seul.",
        ],
        button: "Ouvrir la newsletter",
        note: "{sent} emails confirmés sur {total}.",
      },
      paymentFailed: {
        subject: "Paiement refusé pour {org}",
        preheader: "Votre offre reste active jusqu'au {date}.",
        title: "Le paiement n'est pas passé",
        body: [
          "Le dernier paiement de l'abonnement {product} de {org} a été refusé.",
          "Votre offre reste active jusqu'au {date}. Mettez à jour le moyen de paiement d'ici là pour la garder.",
        ],
        button: "Mettre à jour le paiement",
        note: "Sans paiement à cette date, {org} passe à l'offre gratuite, sans rien perdre.",
      },
      backToFree: {
        subject: "{org} est passée à l'offre gratuite",
        preheader: "Vos newsletters, contacts et réglages sont conservés.",
        title: "Retour à l'offre gratuite",
        body: [
          "L'abonnement {product} de {org} est terminé : l'organisation utilise maintenant l'offre gratuite.",
          "Vos newsletters, contacts, intégrations et réglages sont conservés. Vous pouvez reprendre une offre à tout moment.",
        ],
        button: "Voir les offres",
      },
      // For the product team only.
      interestDigest: {
        subject: "Demandes d'intégration du {day} : {count}",
        preheader: "{summary}",
        title: "Demandes d'intégration de la veille",
        body: ["Par outil : {summary}.", "Total depuis l'ouverture : {total}."],
        button: "Ouvrir la liste",
      },
      // Enrichment: for the product team only.
      enrichAlert: {
        subject: "Enrichissement : {share} % du plafond atteint ({what})",
        preheader: "Consommé : {used} sur {limit}.",
        title: "Plafond d'enrichissement à {share} %",
        body: [
          "Période {period}, {what} : {used} consommés sur {limit}, il reste {left}.",
          "Rythme du mois : {perDay} lignes par jour, soit environ {projected} lignes à la fin du mois.",
        ],
        button: "Ouvrir l'application",
      },
      enrichRefused: {
        subject: "Enrichissement en attente : le service refuse les appels ({status})",
        preheader: "{cause}",
        title: "Enrichissement en attente",
        body: [
          "Le service de données d'entreprise refuse les appels (code {status}) : {cause}.",
          "Les tâches attendent et reprendront seules. Reprise annoncée : {until}.",
        ],
        button: "Ouvrir l'application",
      },
      automationPaused: {
        subject: "Envois automatiques en pause : {workspace}",
        preheader: "{detail}",
        title: "Envois automatiques en pause",
        body: [
          "Les e-mails transactionnels et les workflows de l’espace {workspace} sont en pause : {detail}",
          "Les newsletters ne sont pas touchées. Un propriétaire reprend les envois automatiques dans E-mails transactionnels.",
        ],
        button: "Ouvrir l'application",
      },
    },
  },
};

// ---------- Stripe subscriptions ----------
export const BILLING_ERR = {
  closed: "Le paiement en ligne n'est pas encore ouvert.",
  unknownPlan: "Offre inconnue.",
  freePlan: "L'offre gratuite ne se paie pas : résiliez l'abonnement pour y revenir.",
  samePlan: "C'est déjà votre offre.",
  noSubscription: "Aucun abonnement en cours.",
  priceMissing: "Cette offre n'est pas encore en vente. Réessayez dans quelques minutes.",
  stripeDown: "Le service de paiement ne répond pas. Réessayez dans un instant.",
  stripeRefused: "Le service de paiement a refusé la demande : ",
  activeSubscription: "Résiliez d'abord l'abonnement en cours (Réglages, Offre et facturation).",
} as const;

// ---------- Contact graph ----------
// Texts produced by the server for the graph: values of mechanical attributes, sentences for
// crossings and movements, errors. Attributes proposed by the AI come in the language of
// the interface (prompt); these are in French like the rest of this file.
export const GRAPH_TEXT = {
  // Rule of a group picked in the graph without an attribute rule.
  memberRule: "contacts de cette branche du graphe ({n})",
  // Angle of the group opened by "Écrire à ces contacts" (write to these contacts).
  writeAngle: "Les contacts « {name} » ({axes}).",
  unknown: "Non renseigné",
  other: "Autres",
  none: "Aucune",
  combo: "{a} + {b}",
  pairGroup: "{a} · {b}",
  traitNames: {
    emailType: "Type d'adresse",
    domainSize: "Comptes par domaine",
    zone: "Grande région",
    timezone: "Fuseau horaire",
    sources: "Sources qui le connaissent",
    gender: "Genre déduit du prénom",
  } as Record<string, string>,
  traitDescriptions: {
    emailType: "Adresse d'entreprise ou messagerie personnelle, lue dans le domaine de l'adresse.",
    domainSize: "Combien de contacts partagent le même domaine : plusieurs comptes d'une même entreprise.",
    zone: "Grande région du monde, déduite du pays.",
    timezone: "Fuseau horaire principal du pays, pour choisir l'heure d'envoi.",
    sources: "Quelles sources branchées connaissent ce contact.",
    gender: "Déduit du prénom seul, corrigeable contact par contact.",
    value: "Valeur lue dans le champ {field}.",
    seniority: "Depuis combien de temps, d'après le champ {field}.",
    recency: "À quand remonte la dernière fois, d'après le champ {field}.",
    amount: "Tranches du champ {field}.",
  } as Record<string, string>,
  emailType: { company: "Adresse d'entreprise", personal: "Messagerie personnelle" },
  domainSize: { single: "Seul sur son domaine", range: "{from} à {to} comptes", atLeast: "{from} comptes et plus" },
  gender: { female: "Femme", male: "Homme", unknown: "Inconnu" } as Record<string, string>,
  zones: {
    westEurope: "Europe de l'Ouest",
    centralEurope: "Europe centrale",
    britishIsles: "Îles britanniques",
    southEurope: "Europe du Sud",
    northAmerica: "Amérique du Nord",
    africa: "Afrique",
  } as Record<string, string>,
  days: { day: "{n} jour", days: "{n} jours", month: "{n} mois", year: "{n} an", years: "{n} ans" },
  ageBuckets: { first: "Moins de {a}", middle: "{a} à {b}", last: "Plus de {a}" },
  recencyBuckets: { first: "Il y a moins de {a}", middle: "Il y a {a} à {b}", last: "Il y a plus de {a}" },
  numberBuckets: { first: "Moins de {a}", middle: "{a} à {b}", last: "{a} et plus" },
  yes: "Oui",
  no: "Non",
  crossing: "{pct} % des contacts « {a} » ({axisA}) ont « {b} » pour {axisB}, contre {base} % de l'ensemble.",
  movement: "{n} personnes sont passées de « {from} » à « {to} » ({axis}).",
  autoRuleText: "Règle calculée par {product} à partir de {fields}.",
  aiRuleText: "Règle proposée par l'IA et appliquée par le code : {rule}",
  clientRuleText: "Votre demande : « {text} ». Règle appliquée : {rule}",
  rejectedReasons: {
    sparse: "Trop peu de contacts ont cette information ({pct} %).",
    unbalanced: "Un seul groupe réunit presque tout le monde ({pct} %).",
    single: "Une seule valeur : rien à décliner.",
    blocked: "Vous avez coupé ce levier.",
    tooSmall: "Les groupes seraient trop petits pour une version chacun.",
    lowScore: "Moins utile pour ce message que les axes proposés.",
  } as Record<string, string>,
  ruleReason: "{name} couvre {pct} % des contacts en {n} groupes.",
  comboReason: "{a}, puis {b} à l'intérieur de chaque groupe.",
  errors: {
    traitNotFound: "Caractéristique introuvable.",
    traitAiDelete: "Une caractéristique proposée par l'IA se coupe, elle ne se supprime pas.",
    traitTextRequired: "Décrivez la caractéristique.",
    traitImpossible: "Impossible avec vos données : ",
    tooManyTraits: "Trop de caractéristiques ajoutées : supprimez-en une.",
    axisNotFound: "Axe introuvable.",
    briefRequired: "Décrivez le message.",
    noGraph: "Le graphe n'est pas encore construit : connectez une source.",
    genderOff: "Le genre déduit n'est pas activé.",
    overrideInvalid: "Valeur refusée pour cette caractéristique.",
    contactNotFound: "Contact introuvable.",
  },
} as const;

// ---------- Languages: server texts moved out of the code ----------
// These tables follow the same rule as the others: French here (reference), translations in
// shared/i18n/<language>.ts. The server serves the language of the request (server/i18n.ts).

// Errors from a provider (providerHttpError), by HTTP status.
export const PROVIDER_HTTP = {
  unauthorized: "clé refusée",
  forbidden: "accès refusé (droits de la clé)",
  notFound: "introuvable",
  tooMany: "trop de requêtes, réessayez plus tard",
  unavailable: "service momentanément indisponible",
  other: "requête refusée (HTTP {status})",
};

// Names of the fields cited in the "too long" and "invalid choice" errors (ERR.tooLong, ERR.invalidOption).
export const FIELD_NAMES = {
  name: "nom",
  email: "email",
  memory: "mémoire",
  type: "type",
  versionCount: "nombre de versions",
  holdoutShare: "part de la version unique",
  holdoutWindow: "fenêtre de mesure",
  timingMode: "heure d'envoi",
  localTime: "heure locale",
  day: "jour",
  windowStart: "début de la fenêtre",
  sendWindow: "fenêtre d'envoi",
  newsletter: "newsletter",
  parts: "parts",
  message: "message",
  values: "valeurs",
  leverName: "nom du levier",
  leverDescription: "description du levier",
  answer: "réponse",
  lever: "levier",
  client: "client",
  sender: "expéditeur",
  replyTo: "adresse de réponse",
  logo: "logo",
};

// Enrichment of contacts through their company (server/enrich). Never the name of the service.
export const ENRICH_TEXT = {
  sourceLabel: "Enrichissement",
  unavailable: "L'enrichissement n'est pas disponible pour le moment.",
  nothingToDo: "Aucune adresse professionnelle à enrichir.",
  // Product team emails.
  what: { rows: "lignes du mois", requests: "appels du jour" } as Record<string, string>,
  causes: { quota: "forfait épuisé", plan: "forfait inactif ou paiement en retard" } as Record<string, string>,
  unknownDate: "non précisée",
};

// Rejections added with the languages.
// Unsubscribe categories (Settings, editor, API).
export const CATEGORY_TEXT = {
  nameRequired: "Donnez un nom à la catégorie.",
  nameTaken: "Une catégorie porte déjà ce nom.",
  tooMany: "{max} catégories au plus.",
  notFound: "Catégorie introuvable.",
  inUse: "Cette catégorie a déjà servi : archivez-la plutôt.",
  newsletterNotFound: "Newsletter introuvable.",
  notEditable: "Une newsletter partie ne change plus de catégorie.",
  // Assistant thread (text returned to the model).
  chosen: "Catégorie choisie : {name}.",
  noneInWorkspace: "L'espace n'a pas de catégorie : rien à choisir.",
  unknown: "Catégorie inconnue : {name}. Catégories possibles : {list}.",
};

export const EXTRA_ERR = {
  unknownCohort: "Groupe inconnu : {id}",
  invalidList: "{label} : {values}",
  workspaceLanguage: "Langue inconnue.",
  // Example data.
  exampleNone: "Cet espace n'a pas de données d'exemple.",
  exampleAfterReal: "Un vrai outil est déjà branché dans cet espace : les données d'exemple ne s'y ajoutent pas.",
  exampleBusy: "Un envoi est en cours dans cet espace : attendez sa fin pour retirer les données d'exemple.",
  exampleConfirm: "Confirmez le retrait des données d'exemple.",
  exampleDemo: "Espace de démonstration : il se recrée avec la commande de démonstration.",
};

// Reasons why a site cannot be read (server/brand/site.ts), appended to ERR.siteUnreachable.
export const SITE_READ_TEXT = {
  timeout: "délai dépassé",
  invalidUrl: "adresse invalide",
  protocol: "protocole refusé",
  refused: "adresse refusée",
  http: "réponse HTTP {status}",
  internal: "adresse interne refusée",
  connection: "connexion impossible ({code})",
  redirects: "trop de redirections",
  notHtml: "la page n'est pas du HTML",
  tooLarge: "fichier trop lourd",
  wrongType: "type de fichier inattendu",
};

// Rule of a cohort in plain language (server/cohorts/engine.ts), shown to the client and given to the AI.
export const RULE_TEXT = {
  quote: "« {v} »",
  eq: "{a} est {v}",
  neq: "{a} n'est pas {v}",
  inMany: "{a} est {list} ou {last}",
  notInMany: "{a} n'est ni {list}",
  listSeparator: ", ",
  norSeparator: " ni ",
  gt: "{a} supérieur à {v}",
  gte: "{a} d'au moins {v}",
  lt: "{a} inférieur à {v}",
  lte: "{a} d'au plus {v}",
  before: "{a} avant le {v}",
  after: "{a} après le {v}",
  withinDays: "{a} dans les {v} derniers jours",
  olderThanDays: "{a} il y a plus de {v} jours",
  exists: "{a} renseigné",
  notExists: "{a} non renseigné",
  and: " et ",
  or: " ou ",
  fallback: "Toutes les personnes qui ne sont dans aucun groupe au-dessus",
  empty: "Aucune règle : personne n'y entre",
  fallbackName: "Tous les autres",
  fallbackAngle: "Message général, sans hypothèse sur la situation de la personne.",
};

// Single version (holdout group): name, angle, rule and end-of-measurement finding (server/holdout).
export const HOLDOUT_TEXT = {
  name: "Version unique",
  angle:
    "Version unique : le même message pour tous les lecteurs, sans hypothèse sur leur situation, leur offre ou leur usage. Elle sert de point de comparaison.",
  rule: "Une part des lecteurs de tous les groupes, tirée au hasard : ils reçoivent la version unique",
  outcomes: { conversion: "paiement ou retour dans le produit", payment: "paiement", return: "retour dans le produit", click: "clic" } as Record<
    string,
    string
  >,
  head: "Newsletter « {name} », sous {days} jours ({what})",
  headWithDate: "Newsletter « {name} » du {date}, sous {days} jours ({what})",
  better: "{head} : versions personnalisées {personalized}, version unique {holdout}.",
  betterRatio: "{head} : versions personnalisées {personalized}, version unique {holdout}, soit {ratio} fois plus.",
  worse: "{head} : la version unique a fait mieux ({holdout} contre {personalized}). Le découpage de cette newsletter est à revoir.",
  same: "{head} : pas d'écart net entre les versions personnalisées ({personalized}) et la version unique ({holdout}).",
};

// Split axes proposed from the levers (server/versions/axes.ts).
export const AXES_TEXT = {
  fieldsGone: "Ses champs ne sont plus dans vos données.",
  tooSmall: "Aucun groupe d'au moins {n} personnes.",
  angle: "Écrire pour ce groupe ({label}) : {rule}. Adapter l'argument et l'exemple à sa situation.",
  labelJoin: " et ",
};

// Brand preview (example content) and default wording of a new brand.
export const BRAND_TEXT = {
  previewSubject: "Aperçu",
  previewParagraph: "**Votre texte commence ici.** Un lien ressemble à [ceci](https://example.com).",
  previewItems: ["**Premier point :** détail", "Deuxième point"],
  previewButton: "Bouton principal",
  previewCalloutTitle: "Encadré",
  previewCalloutText: "Un encadré pour une information importante.",
  greeting: "Bonjour,",
  signOff: "À bientôt",
  writingRules: [
    "- Jamais de tiret long (cadratin ou demi-cadratin) : des virgules ou un tiret normal.",
    "- Commencer par le bénéfice pour le lecteur, pas par le contexte.",
    "- Si le message vise un groupe précis, le dire dès la première phrase.",
    "- Phrases courtes. Ton direct et humain. Ne pas survendre.",
    "- Le lien principal apparaît dans la première phrase et dans un bouton.",
    "- Emojis avec parcimonie.",
  ],
};

// ---------- API and MCP ----------
// Response messages of the public API (/v1) and of the MCP tools. The (stable) code comes with each message.
export const API_ERR = {
  missingKey: "Clé d'API manquante : en-tête Authorization: Bearer mf_live_…",
  invalidKey: "Clé d'API invalide ou révoquée.",
  keyOwnerGone: "La personne qui a créé cette clé n'a plus accès à cet espace : créez une nouvelle clé.",
  scopeMissing: "Cette clé ne porte pas le droit « {scope} ».",
  rateLimited: "Trop de requêtes pour cet espace de travail (toutes ses clés) : réessayez dans {seconds} s.",
  modelSendRate: "Trop d'envois d'e-mails transactionnels cette heure-ci pour cet espace de travail.",
  idempotencyConflict: "Cette clé d'idempotence a déjà servi pour une autre requête.",
  idempotencyInFlight: "Une requête avec cette clé d'idempotence est en cours.",
  idempotencyRequired: "En-tête Idempotency-Key obligatoire pour cette requête.",
  idempotencyInvalid: "Idempotency-Key : 1 à {n} caractères visibles.",
  invalidCursor: "Curseur de pagination invalide.",
  invalidInput: "Données invalides : ",
  notFound: "Introuvable.",
  planRequired: "Les workflows et les e-mails transactionnels font partie des offres payantes.",
  routeNotFound: "Route inconnue. La liste est dans /v1/openapi.json.",
  bodyTooLarge: "Requête trop volumineuse.",
  internal: "Erreur interne. Référence : ",
  keyName: "Donnez un nom à la clé.",
  keyScopes: "Choisissez au moins un droit : lecture, ecriture, envoi.",
  keyLimit: "Nombre maximal de clés atteint pour cet espace : révoquez-en une.",
  keyManage: "Seuls un propriétaire ou un administrateur gèrent les clés d'API.",
  confirmRequired: "Envoi réel : confirm doit valoir true.",
  modelNotDirect: "Un e-mail transactionnel s'envoie par un logiciel d'envoi direct (Amazon SES, Resend).",
  modelNotReady: "Toutes les versions doivent être écrites et validées avant de créer l'e-mail.",
  modelArchived: "Cet e-mail est archivé.",
  modelNoSender: "Indiquez l'adresse d'expédition dans les réglages d'envoi.",
  modelExcluded: "Cette adresse est exclue (désinscription, rebond, plainte ou exclusion) : rien n'est parti.",
  modelNoVersion: "Aucune version de cet e-mail ne correspond à cette personne.",
  modelEmail: "Une adresse email valide est attendue.",
  sendUncertain:
    "Le fournisseur n'a pas répondu à temps : l'email est peut-être parti. Il ne sera pas renvoyé avec cette clé d'idempotence ; vérifiez chez votre fournisseur.",
  webhookUrl: "Adresse de webhook invalide : https et un hôte public sont attendus.",
  webhookEvents: "Choisissez au moins un événement : ",
  webhookLimit: "Nombre maximal de webhooks atteint pour cet espace.",
  contactsTooMany: "Trop de contacts en une requête (maximum {n}).",
  contactEmail: "Adresse email invalide : ",
  mcpOrigin: "Origine refusée.",
  nothingToCancel: "Rien à annuler : cette newsletter n'est ni programmée ni en cours d'envoi.",
  notSent: "Cette newsletter n'est pas encore partie : aucun résultat.",
  groupNotFound: "Ce groupe n'existe pas dans cette newsletter.",
} as const;

// Texts of the API responses (reason a version was chosen, test event). Translated like the other
// tables (shared/i18n/<language>.ts). The MCP tool descriptions and the OpenAPI are in English, in the code.
export const API_TEXT = {
  modelReason: "Groupe « {name} » : {rule}",
  modelFallback: "Aucun groupe ne correspond : version « {name} » (tous les autres).",
  testEventNote: "Événement de test : l'adresse répond et la signature se vérifie.",
} as const;
// ---------- end of API and MCP ----------

// ---------- Workflows and transactional emails ("automation" feature) ----------
// Errors (API, MCP, interface) and reasons shown in the log. Translated like the other tables.
export const AUTOMATION_ERR = {
  variableMissing: "Variable obligatoire manquante : {name}.",
  variableInvalid: "Valeur invalide pour la variable {name} ({type}).",
  variableTooLong: "Valeur trop longue pour la variable {name} ({n} caractères au plus).",
  variableUnknown: "Variable inconnue de cet e-mail : {name}.",
  linkNotAllowed: "Lien refusé pour la variable {name} : http ou https, sur un domaine autorisé de l'e-mail.",
  variableNotLink:
    "Variable placée dans l'adresse d'un lien ou d'un bouton : {names}. Une adresse ne prend qu'une variable de type lien : changez son type en « lien ».",
  variablesInvalid: "Variables invalides : {detail}.",
  unknownTags: "Balises sans variable déclarée dans cet e-mail : {tags}. Déclarez-les avant tout envoi.",
  templateInvalid: "Cet e-mail a des balises sans variable déclarée : {tags}.",
  duplicateSend:
    "Même e-mail, même destinataire et mêmes variables il y a moins de {minutes} minutes : rien n'est parti. allowDuplicate: true pour envoyer quand même.",
  recipientCap: "Ce destinataire a déjà reçu cet e-mail {n} fois en 24 heures.",
  dailyCap: "Plafond quotidien des envois automatiques atteint pour cet espace ({n}).",
  automationPaused:
    "Les envois automatiques de cet espace sont en pause (taux de rebonds ou de plaintes trop haut). Un propriétaire les reprend dans E-mails transactionnels.",
  templateNotAllowed: "Cette clé n'a pas le droit d'envoyer cet e-mail.",
  ipNotAllowed: "Adresse IP refusée pour cette clé.",
  kindRequired: "Choisissez les destinataires de l'e-mail : même les désinscrits, ou sauf les désinscrits.",
  domainInvalid: "Domaine invalide : {domain}.",
  categoryNotFound: "Catégorie introuvable.",
  ipInvalid: "Adresse IP invalide : {ip}.",
  notDirect: "Les workflows et les e-mails transactionnels partent par un logiciel d'envoi direct (Amazon SES, Resend).",
  testNoAddress: "Aucune adresse de test.",
  eventName: "Nom d'événement invalide : lettres, chiffres, point, tiret, deux-points, 80 caractères au plus.",
  eventEmail: "Adresse de la personne manquante ou invalide.",
  eventDate: "occurredAt doit être une date ISO 8601, par exemple 2026-12-23T09:30:00Z.",
  pauseNotActive: "Seul un workflow actif se met en pause.",
  templateInUse: "Cet e-mail sert dans un workflow en cours : {workflows}. Retirez-le de ses étapes d'abord.",
  sourceNoConnection: "Branchez d'abord cette source dans les intégrations.",
  sourceUnknown: "Source d'événements inconnue.",
  devOnly: "Réservé au développement.",
  workflowInvalid: "Workflow invalide : {detail}.",
  workflowNotFound: "Workflow introuvable.",
  workflowConflict: "Ce workflow vient d'être modifié ailleurs (un autre onglet ou une autre personne).",
  workflowNotReady: "La liste de contrôle n'est pas complète : rien n'est activé.",
  describeRequired: "Décrivez le workflow en une ou deux phrases.",
  describeImpossible: "Pas de workflow à proposer : ",
  personalizationInvalid: "Personnalisation invalide : {detail}.",
  hookBody: "Corps illisible : un objet JSON est attendu.",
  hookEmail: "Adresse de la personne introuvable au champ « {path} ».",
  hookSignature: "Signature absente ou invalide.",
} as const;

export const AUTOMATION_TEXT = {
  breakerBounces: "Taux de rebonds de {rate} sur {sends} envois en {hours} heures.",
  breakerComplaints: "Taux de plaintes de {rate} sur {sends} envois en {hours} heures.",
  sourceApi: "API",
  sourceMcp: "MCP",
  sourceWorkflow: "Workflow",
  sourceTest: "Essai",
  sourceInterface: "Interface",
  revisionCreated: "Création",
  revisionUpdated: "Modification",
  workflowDefaultName: "Workflow du {date}",
} as const;
// ---------- end of Workflows and transactional emails ----------

// ---------- Self-hosted edition (MAILFIT_EDITION=self) ----------
// Accounts, AI provider settings, public address. Translated like the other tables.
export const EDITION_TEXT = {
  signupClosed: "Cette installation a déjà son compte : connectez-vous.",
  oneOrganization: "Cette installation a une seule organisation.",
  agencyUnavailable: "Le mode agence n'est pas disponible dans cette édition.",
  invitationsUnavailable: "Cette édition a un seul compte : pas d'invitation.",
  // AI settings.
  aiKindInvalid: "Choisissez un fournisseur d'IA.",
  aiNone: "Aucune IA n'est réglée sur cette installation : choisissez-en une dans Réglages > IA et enrichissement.",
  badgeKept: "Dans cette édition, la mention reste en bas des e-mails.",
  aiBadAddress: "Adresse invalide : une adresse http:// ou https:// est attendue, par exemple https://api.openai.com/v1.",
  aiModelRequired: "Indiquez le nom du modèle.",
  aiKeyRequired: "Indiquez la clé d'API.",
  aiKeyRefused: "Clé refusée par le service : vérifiez-la ou créez-en une nouvelle.",
  aiModelUnknown: "Modèle inconnu du service : {model}. Vérifiez son nom exact dans la liste des modèles du service.",
  aiNotFound: "Le service ne répond pas à cette adresse : vérifiez l'adresse de base (elle finit souvent par /v1).",
  aiUnreachable: "Adresse injoignable : {url}. Vérifiez l'adresse et que le service est lancé.",
  aiTimeout: "Le modèle {model} n'a pas répondu à temps.",
  aiRateLimited: "Le service limite les demandes : réessayez dans un moment.",
  aiServiceError: "Le service a répondu par une erreur {status} : {detail}",
  aiContextTooLong: "La demande est trop longue pour le modèle {model} : choisissez un modèle qui accepte un contexte plus long.",
  aiUnusableAnswer:
    "Le modèle {model} a rendu une réponse inutilisable ({detail}). Réessayez, ou essayez un autre modèle dans Réglages > IA et enrichissement.",
  aiNotJson: "pas de JSON lisible",
  aiMissingFields: "champs manquants ou invalides : {fields}",
  aiEmptyAnswer: "réponse vide",
  aiRefused: "le modèle a refusé la demande",
  aiCutAnswer: "réponse coupée",
  aiNoImages: "Le modèle {model} ne lit pas les images.",
  // Public address and sending from this computer.
  publicAddressInvalid: "Adresse publique invalide : une adresse https:// sans chemin est attendue, par exemple https://newsletter.exemple.fr.",
  localAddressBlocked:
    "Envoi bloqué : le lien de désinscription ou les images mèneraient à cet ordinateur, que vos lecteurs ne peuvent pas joindre. Renseignez une adresse publique (Réglages > Envoi).",
} as const;
