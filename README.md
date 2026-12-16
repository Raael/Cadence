\# Cadence MVP



Moteur léger d'aide à la rétention et à la récupération de marge pour les modèles récurrents (SaaS et ETI à revenus récurrents / réassort physique), basé sur des règles configurables, des garde-fous de marge, un suivi d'attribution et un dashboard local.



\## Ce que fait le MVP



\- \*\*Calcul d'offre encadré (`POST /webhooks/churn/:clientSlug`)\*\* : évalue un signal (`eventName`, montant, récurrence, historique encaissé) selon les règles du client (`defaultRule` + `eventRules`), applique les plafonds de remise / prix plancher et met en `QUARANTAINE` les payloads invalides.

\- \*\*Callback sortant\*\* : pousse l'offre calculée (dont `offerId`, `prixRemise`, `remisePct`, `attributionWindowDays`) vers l'URL configurée (`callbackUrl`) afin que l'équipe client (CSM, ADV, commerce) exécute le closing avec son propre canal et son propre branding de paiement (ex. Stripe Payment Link / Invoice).

\- \*\*Réconciliation d'issue (`POST /webhooks/outcome/:clientSlug`)\*\* : enregistre le résultat d'une offre (`ACCEPTED`, `REJECTED`, `MANUAL\_OVERRIDE`) et le montant encaissé (`collectedAmount`) pour le calcul de CA récupéré et de part variable.

\- \*\*Dashboard \& simulateur (`GET /dashboard`)\*\* : affiche les KPIs (offres OK, offres acceptées, CA récupéré, part estimée), un simulateur de règle et l'historique récent lu depuis `events.jsonl`.



\## Structure du projet



```text

Cadence/

├── server.js          # API Express, moteur de règles, réconciliation et dashboard HTML

├── config.json        # Configuration multi-clients (tokens, callbackUrl, règles, garde-fous)

├── events.jsonl       # Journal append-only des offres (OFFER) et issues (OUTCOME)

├── start-server.bat   # Script de lancement sous Windows

└── README.md

